import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  fetchBondingCurveState,
  getCurrentPrice,
  getBondingCurvePDA,
  BondingCurveState,
} from "./pumpfun";
import { info, warn, error, sleep, pnlPercent, shortenAddress, lamportsToSol } from "./utils";

export interface OpenPosition {
  mint: PublicKey;
  deployer: PublicKey;
  entryPrice: number;
  entryTime: number;
  buySolAmount: number;
  tokenBalance: bigint;
  bondingCurve: PublicKey;
  buyTxSig: string;
}

export type SellTrigger = "take_profit" | "stop_loss" | "time_limit" | "manual";

export interface SellResult {
  mint: PublicKey;
  entryPrice: number;
  exitPrice: number;
  pnlPercent: number;
  trigger: SellTrigger;
  sellTxSig: string | null;
  sellAmountSol: number;
}

type SellCallback = (position: OpenPosition, trigger: SellTrigger) => Promise<string | null>;
type UpdateCallback = (mint: string, currentPrice: number) => void;

export class Monitor {
  private connection: Connection;
  private positions: Map<string, OpenPosition> = new Map();
  private intervals: Map<string, ReturnType<typeof setInterval>> = new Map();
  private onSell: SellCallback;
  private onUpdate: UpdateCallback | null;
  private takeProfitMultiplier: number;
  private stopLossMultiplier: number;
  private timeLimitSeconds: number;
  private running = false;

  constructor(
    connection: Connection,
    onSell: SellCallback,
    takeProfitMultiplier: number,
    stopLossMultiplier: number,
    timeLimitSeconds: number,
    onUpdate?: UpdateCallback,
  ) {
    this.connection = connection;
    this.onSell = onSell;
    this.onUpdate = onUpdate ?? null;
    this.takeProfitMultiplier = takeProfitMultiplier;
    this.stopLossMultiplier = stopLossMultiplier;
    this.timeLimitSeconds = timeLimitSeconds;
  }

  addPosition(position: OpenPosition): void {
    const key = position.mint.toBase58();
    if (this.positions.has(key)) {
      warn("Position already tracked: %s", shortenAddress(key));
      return;
    }

    this.positions.set(key, position);
    info(
      "Monitoring position: mint=%s entry=%.8f SOL time=%s",
      shortenAddress(key),
      position.entryPrice,
      new Date(position.entryTime).toISOString(),
    );

    this.startMonitoring(position);
  }

  removePosition(mint: PublicKey): void {
    const key = mint.toBase58();
    const interval = this.intervals.get(key);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(key);
    }
    this.positions.delete(key);
  }

  private startMonitoring(position: OpenPosition): void {
    const key = position.mint.toBase58();

    const interval = setInterval(async () => {
      if (!this.running) return;
      if (!this.positions.has(key)) {
        clearInterval(interval);
        this.intervals.delete(key);
        return;
      }

      try {
        const bcState = await fetchBondingCurveState(
          this.connection,
          position.bondingCurve,
        );
        const currentPrice = getCurrentPrice(bcState);

        if (this.onUpdate) {
          this.onUpdate(key, currentPrice);
        }

        const elapsed = (Date.now() - position.entryTime) / 1000;

        const tpPrice = position.entryPrice * this.takeProfitMultiplier;
        const slPrice = position.entryPrice * this.stopLossMultiplier;

        if (currentPrice >= tpPrice) {
          info(
            "Take-profit triggered: mint=%s entry=%.8f current=%.8f (%.2fx)",
            shortenAddress(key),
            position.entryPrice,
            currentPrice,
            currentPrice / position.entryPrice,
          );
          clearInterval(interval);
          this.intervals.delete(key);
          await this.executeSell(position, "take_profit");
          return;
        }

        if (currentPrice <= slPrice) {
          info(
            "Stop-loss triggered: mint=%s entry=%.8f current=%.8f (-%.1f%%)",
            shortenAddress(key),
            position.entryPrice,
            currentPrice,
            ((position.entryPrice - currentPrice) / position.entryPrice) * 100,
          );
          clearInterval(interval);
          this.intervals.delete(key);
          await this.executeSell(position, "stop_loss");
          return;
        }

        if (elapsed >= this.timeLimitSeconds) {
          info(
            "Time limit reached: mint=%s elapsed=%.0fs",
            shortenAddress(key),
            elapsed,
          );
          clearInterval(interval);
          this.intervals.delete(key);
          await this.executeSell(position, "time_limit");
          return;
        }

        const pnl = pnlPercent(position.entryPrice, currentPrice);
        info(
          "Monitor: mint=%s price=%.8f pnl=%.1f%% elapsed=%.0fs",
          shortenAddress(key),
          currentPrice,
          pnl,
          elapsed,
        );
      } catch (err) {
        warn(
          "Monitor error for mint %s: %s",
          shortenAddress(key),
          (err as Error).message,
        );
      }
    }, 3000);

    this.intervals.set(key, interval);
  }

  private async executeSell(
    position: OpenPosition,
    trigger: SellTrigger,
  ): Promise<void> {
    const key = position.mint.toBase58();

    try {
      const sig = await this.onSell(position, trigger);
      if (sig) {
        info("Sell successful: mint=%s trigger=%s sig=%s", shortenAddress(key), trigger, shortenAddress(sig, 8));
      } else {
        warn("Sell returned no signature for mint=%s", shortenAddress(key));
      }
    } catch (err) {
      error("Sell failed for mint=%s: %s", shortenAddress(key), (err as Error).message);
    } finally {
      this.removePosition(position.mint);
    }
  }

  async closeAllPositions(
    onSell: SellCallback,
  ): Promise<void> {
    info("Closing all positions (%d active)...", this.positions.size);
    const positions = [...this.positions.values()];
    for (const position of positions) {
      try {
        await onSell(position, "manual");
      } catch (err) {
        error("Error closing position %s: %s", shortenAddress(position.mint.toBase58()), (err as Error).message);
      }
      this.removePosition(position.mint);
    }
  }

  getActiveCount(): number {
    return this.positions.size;
  }

  getPositions(): OpenPosition[] {
    return [...this.positions.values()];
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
    for (const [key, interval] of this.intervals) {
      clearInterval(interval);
    }
    this.intervals.clear();
    this.positions.clear();
  }
}
