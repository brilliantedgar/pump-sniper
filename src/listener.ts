import {
  Connection,
  PublicKey,
  ParsedTransactionWithMeta,
  PartiallyDecodedInstruction,
} from "@solana/web3.js";
import {
  PUMP_FUN_PROGRAM_ID,
  getBondingCurvePDA,
} from "./pumpfun";
import { info, warn, error, sleep, shortenAddress } from "./utils";

export interface TokenCreateEvent {
  mint: PublicKey;
  deployer: PublicKey;
  bondingCurve: PublicKey;
  signature: string;
  timestamp: number;
}

export interface DeployerBuyEvent {
  mint: PublicKey;
  deployer: PublicKey;
  amountSol: number;
  signature: string;
}

type CreateCallback = (event: TokenCreateEvent) => void;
type DeployerBuyCallback = (event: DeployerBuyEvent) => void;

const CREATE_LOG = "Instruction: Create";
const BUY_LOG = "Instruction: Buy";

function extractCreateEvent(
  tx: ParsedTransactionWithMeta,
  signature: string,
): TokenCreateEvent | null {
  try {
    const instructions = tx.transaction.message.instructions;
    const accountKeys = tx.transaction.message.accountKeys;
    const staticKeys = accountKeys.map((ak) => new PublicKey(ak.pubkey));

    for (const ix of instructions) {
      if (!("programId" in ix)) continue;
      const ixProgramId = ix.programId;
      if (!ixProgramId.equals(PUMP_FUN_PROGRAM_ID)) continue;

      if (!("accounts" in ix)) continue;
      const accounts = ix.accounts;
      if (!Array.isArray(accounts) || accounts.length < 2) continue;
      if (typeof accounts[0] !== "number") continue;

      const mintIdx = accounts[0];
      const mint = staticKeys[mintIdx];
      if (!mint) continue;

      let deployer: PublicKey | null = null;
      for (let i = 1; i < accounts.length; i++) {
        const idx = accounts[i];
        if (typeof idx !== "number") continue;
        const key = staticKeys[idx];
        if (key && accountKeys[idx]?.signer) {
          deployer = key;
          break;
        }
      }

      if (!deployer) {
        deployer = staticKeys[0] ?? null;
      }
      if (!deployer) continue;

      const bondingCurve = getBondingCurvePDA(mint);

      return {
        mint,
        deployer: deployer!,
        bondingCurve,
        signature,
        timestamp: Date.now(),
      };
    }

    return null;
  } catch (err) {
    error("Failed to parse create event: %s", (err as Error).message);
    return null;
  }
}

function extractBuyFromDeployer(
  tx: ParsedTransactionWithMeta,
  deployer: PublicKey,
  mint: PublicKey,
  signature: string,
): DeployerBuyEvent | null {
  try {
    const accountKeys = tx.transaction.message.accountKeys;
    const preBalances = tx.meta?.preTokenBalances ?? [];
    const postBalances = tx.meta?.postTokenBalances ?? [];

    let deployerPre: number | undefined;
    let deployerPost: number | undefined;
    const mintStr = mint.toBase58();

    for (const bal of preBalances) {
      if (bal.mint === mintStr && bal.owner === deployer.toBase58()) {
        deployerPre = bal.uiTokenAmount.uiAmount ?? 0;
      }
    }
    for (const bal of postBalances) {
      if (bal.mint === mintStr && bal.owner === deployer.toBase58()) {
        deployerPost = bal.uiTokenAmount.uiAmount ?? 0;
      }
    }

    if (deployerPost !== undefined && deployerPost > (deployerPre ?? 0)) {
      const preSol = tx.meta?.preBalances?.[0] ?? 0;
      const postSol = tx.meta?.postBalances?.[0] ?? 0;
      const solSpent = (preSol - postSol) / 1_000_000_000;

      return {
        mint,
        deployer,
        amountSol: Math.max(0, solSpent),
        signature,
      };
    }

    return null;
  } catch (err) {
    return null;
  }
}

export class Listener {
  private connection: Connection;
  private subscriptionId: number | null = null;
  private onNewToken: CreateCallback;
  private onDeployerBuy: DeployerBuyCallback | null;
  private trackedTokens: Map<string, TokenCreateEvent> = new Map();
  private deployerPollIntervals: Map<string, ReturnType<typeof setInterval>> =
    new Map();
  private shownSignatures: Set<string> = new Set();
  private running = false;

  private deployerBuyWindowMs: number;

  constructor(
    rpcUrl: string,
    wssUrl: string,
    onNewToken: CreateCallback,
    onDeployerBuy?: DeployerBuyCallback,
    deployerBuyWindowMs = 30000,
  ) {
    this.connection = new Connection(rpcUrl, {
      wsEndpoint: wssUrl,
      commitment: "confirmed",
    });
    this.onNewToken = onNewToken;
    this.onDeployerBuy = onDeployerBuy ?? null;
    this.deployerBuyWindowMs = deployerBuyWindowMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    this.subscriptionId = this.connection.onLogs(
      PUMP_FUN_PROGRAM_ID,
      async (logs, ctx) => {
        if (!logs.logs.some((l) => l.includes(CREATE_LOG))) return;

        const sig = logs.signature;
        if (this.shownSignatures.has(sig)) return;
        this.shownSignatures.add(sig);

        if (this.shownSignatures.size > 10000) {
          const entries = [...this.shownSignatures].slice(5000);
          this.shownSignatures = new Set(entries);
        }

        info(
          "New token detected: %s",
          shortenAddress(sig, 8),
        );

        try {
          await sleep(1500);
          const tx = await this.fetchParsedTx(sig);
          if (!tx) {
            warn("Could not fetch tx for sig %s", shortenAddress(sig, 8));
            return;
          }

          const event = extractCreateEvent(tx, sig);
          if (!event) {
            warn("Could not parse create event from %s", shortenAddress(sig, 8));
            return;
          }

          info(
            "Token created: mint=%s deployer=%s",
            shortenAddress(event.mint.toBase58()),
            shortenAddress(event.deployer.toBase58()),
          );

          this.trackedTokens.set(event.mint.toBase58(), event);
          this.startDeployerWatch(event);
          this.onNewToken(event);
        } catch (err) {
          error("Error processing create: %s", (err as Error).message);
        }
      },
      "confirmed",
    );

    info("Listener started, watching pump.fun program logs");
  }

  stop(): void {
    this.running = false;
    if (this.subscriptionId !== null) {
      this.connection.removeOnLogsListener(this.subscriptionId);
      this.subscriptionId = null;
    }
    for (const [mint, interval] of this.deployerPollIntervals) {
      clearInterval(interval);
    }
    this.deployerPollIntervals.clear();
    this.trackedTokens.clear();
    info("Listener stopped");
  }

  private async startDeployerWatch(
    event: TokenCreateEvent,
  ): Promise<void> {
    const mintKey = event.mint.toBase58();
    const deployer = event.deployer;
    let seenSignatures = new Set<string>();
    let elapsed = 0;
    const pollMs = 800;
    let found = false;

    const interval = setInterval(async () => {
      if (!this.running || found) {
        clearInterval(interval);
        this.deployerPollIntervals.delete(mintKey);
        return;
      }

      elapsed += pollMs;
      if (elapsed > this.deployerBuyWindowMs) {
        warn(
          "Deployer buy watch expired for mint %s",
          shortenAddress(mintKey),
        );
        clearInterval(interval);
        this.deployerPollIntervals.delete(mintKey);
        this.trackedTokens.delete(mintKey);
        return;
      }

      try {
        const sigs = await this.connection.getSignaturesForAddress(
          deployer,
          { limit: 10 },
          "confirmed",
        );

        for (const sigInfo of sigs) {
          if (seenSignatures.has(sigInfo.signature)) continue;
          seenSignatures.add(sigInfo.signature);

          const tx = await this.fetchParsedTx(sigInfo.signature);
          if (!tx) continue;

          const buy = extractBuyFromDeployer(
            tx,
            deployer,
            event.mint,
            sigInfo.signature,
          );

          if (buy) {
            found = true;
            info(
              "Deployer buy detected: sol=%.4f sig=%s",
              buy.amountSol,
              shortenAddress(buy.signature, 8),
            );
            clearInterval(interval);
            this.deployerPollIntervals.delete(mintKey);
            if (this.onDeployerBuy) {
              this.onDeployerBuy(buy);
            }
            return;
          }
        }
      } catch (err) {
        warn("Deployer poll error: %s", (err as Error).message);
      }
    }, pollMs);

    this.deployerPollIntervals.set(mintKey, interval);
  }

  private async fetchParsedTx(
    signature: string,
  ): Promise<ParsedTransactionWithMeta | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const tx = await this.connection.getParsedTransaction(signature, {
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        });
        if (tx) return tx;
        await sleep(500 * Math.pow(2, attempt));
      } catch (err) {
        await sleep(500 * Math.pow(2, attempt));
      }
    }
    return null;
  }

  getTrackedTokens(): Map<string, TokenCreateEvent> {
    return this.trackedTokens;
  }
}
