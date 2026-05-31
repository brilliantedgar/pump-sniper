import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { loadConfig } from "./config";
import { loadKeypair, checkBalance, getBalance } from "./wallet";
import { Listener, DeployerBuyEvent, TokenCreateEvent } from "./listener";
import { Monitor, OpenPosition } from "./monitor";
import {
  buildBuyTransaction,
  buildSellTransaction,
  fetchBondingCurveState,
  getCurrentPrice,
  getBondingCurvePDA,
} from "./pumpfun";
import { sendBundleAndWait } from "./jito";
import {
  info,
  warn,
  error,
  sleep,
  shortenAddress,
  lamportsToSol,
} from "./utils";

async function main(): Promise<void> {
  info("=== Pump Sniper Bot Starting (Frontrun Mode) ===");

  const config = loadConfig();
  info("Config loaded successfully");

  const keypair = loadKeypair(config.privateKey);
  const connection = new Connection(config.rpcUrl, {
    commitment: "confirmed",
  });

  await checkBalance(
    connection,
    keypair.publicKey,
    config.buyAmountSol + lamportsToSol(config.jitoTipLamports) + 0.01,
  );
  info("Balance check passed");

  const activePositions = new Map<string, OpenPosition>();
  const pendingBuys = new Set<string>();
  let shuttingDown = false;

  function buildSellCallback() {
    return async (position: OpenPosition, trigger: string) => {
      const mintKey = position.mint.toBase58();
      try {
        const bcState = await fetchBondingCurveState(
          connection,
          position.bondingCurve,
        );
        const currentPrice = getCurrentPrice(bcState);

        const ata = getAssociatedTokenAddressSync(
          position.mint,
          keypair.publicKey,
          false,
        );

        let tokenBalance: bigint;
        try {
          const tokenAccount = await connection.getTokenAccountBalance(ata);
          tokenBalance = BigInt(
            Math.floor(
              (tokenAccount.value.uiAmount ?? 0) *
                Math.pow(10, tokenAccount.value.decimals),
            ),
          );
        } catch {
          tokenBalance = position.tokenBalance;
        }

        if (tokenBalance <= 0n) {
          warn("No tokens to sell for mint=%s", shortenAddress(mintKey));
          activePositions.delete(mintKey);
          return null;
        }

        const { tx: sellTx, estimatedSolOut } = await buildSellTransaction(
          connection,
          keypair,
          position.mint,
          tokenBalance,
          config.slippageBps,
        );

        const { blockhash } = await connection.getLatestBlockhash("confirmed");
        sellTx.recentBlockhash = blockhash;
        sellTx.sign(keypair);

        await sendBundleAndWait(
          [sellTx],
          config.jitoTipLamports,
          keypair.publicKey,
        );

        const pnl = ((currentPrice - position.entryPrice) / position.entryPrice) * 100;
        info(
          "SELL: mint=%s trigger=%s entry=%.8f exit=%.8f pnl=%.1f%% sol_out=%.6f sig=%s",
          shortenAddress(mintKey),
          trigger,
          position.entryPrice,
          currentPrice,
          pnl,
          lamportsToSol(Number(estimatedSolOut)),
          shortenAddress(sellTx.signature?.toString() ?? "", 8),
        );

        activePositions.delete(mintKey);

        const newBalance = await getBalance(connection, keypair.publicKey);
        info("New wallet balance: %.4f SOL | Active positions: %d", newBalance, activePositions.size);

        return sellTx.signature?.toString() ?? null;
      } catch (err) {
        error(
          "Sell execution error for mint=%s: %s",
          shortenAddress(mintKey),
          (err as Error).message,
        );
        activePositions.delete(mintKey);
        return null;
      }
    };
  }

  const monitor = new Monitor(
    connection,
    buildSellCallback(),
    config.takeProfitMultiplier,
    config.stopLossMultiplier,
    config.timeLimitSeconds,
    (mint, currentPrice) => {
      const pos = activePositions.get(mint);
      if (pos) {
        const pnl =
          ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;
        info(
          "Position: mint=%s price=%.8f pnl=%.1f%% elapsed=%ds",
          shortenAddress(mint),
          currentPrice,
          pnl,
          Math.floor((Date.now() - pos.entryTime) / 1000),
        );
      }
    },
  );
  monitor.start();

  const executeBuy = async (event: TokenCreateEvent): Promise<boolean> => {
    const mintKey = event.mint.toBase58();

    if (pendingBuys.has(mintKey) || activePositions.has(mintKey)) {
      return false;
    }

    if (monitor.getActiveCount() >= config.maxConcurrentSnipes) {
      warn(
        "Max concurrent snipes reached (%d), skipping mint=%s",
        config.maxConcurrentSnipes,
        shortenAddress(mintKey),
      );
      return false;
    }

    pendingBuys.add(mintKey);

    info(
      ">> FRONTRUNNING: mint=%s deployer=%s amount=%.4f SOL",
      shortenAddress(mintKey),
      shortenAddress(event.deployer.toBase58()),
      config.buyAmountSol,
    );

    try {
      const currentBalance = await getBalance(connection, keypair.publicKey);
      const requiredSol =
        config.buyAmountSol + lamportsToSol(config.jitoTipLamports) + 0.005;

      if (currentBalance < requiredSol) {
        error(
          "Insufficient balance for snipe: have %.4f need %.4f SOL",
          currentBalance,
          requiredSol,
        );
        return false;
      }

      const { tx: buyTx, estimatedTokens, bondingCurve } =
        await buildBuyTransaction(
          connection,
          keypair,
          event.mint,
          config.buyAmountSol,
          config.slippageBps,
        );

      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      buyTx.recentBlockhash = blockhash;
      buyTx.sign(keypair);

      await sendBundleAndWait(
        [buyTx],
        config.jitoTipLamports,
        keypair.publicKey,
      );

      await sleep(2000);

      const bcState = await fetchBondingCurveState(connection, bondingCurve);
      const entryPrice = getCurrentPrice(bcState);

      const ata = getAssociatedTokenAddressSync(
        event.mint,
        keypair.publicKey,
        false,
      );

      let tokenBalance: bigint;
      try {
        const tokenAccount = await connection.getTokenAccountBalance(ata);
        tokenBalance = BigInt(
          Math.floor(
            (tokenAccount.value.uiAmount ?? 0) *
              Math.pow(10, tokenAccount.value.decimals),
          ),
        );
      } catch {
        tokenBalance = estimatedTokens;
      }

      const position: OpenPosition = {
        mint: event.mint,
        deployer: event.deployer,
        entryPrice,
        entryTime: Date.now(),
        buySolAmount: config.buyAmountSol,
        tokenBalance,
        bondingCurve,
        buyTxSig: buyTx.signature?.toString() ?? "",
      };

      activePositions.set(mintKey, position);
      monitor.addPosition(position);

      info(
        "BUY CONFIRMED: mint=%s price=%.8f tokens=%s sol_spent=%.4f sig=%s",
        shortenAddress(mintKey),
        entryPrice,
        tokenBalance.toString(),
        config.buyAmountSol,
        shortenAddress(buyTx.signature?.toString() ?? "", 8),
      );

      return true;
    } catch (err) {
      error("Buy failed for mint=%s: %s", shortenAddress(mintKey), (err as Error).message);
      return false;
    } finally {
      pendingBuys.delete(mintKey);
    }
  };

  const executeSell = async (mint: PublicKey, trigger: string): Promise<boolean> => {
    const mintKey = mint.toBase58();
    const position = activePositions.get(mintKey);
    if (!position) return false;

    const sellFn = buildSellCallback();
    const sig = await sellFn(position, trigger);
    return sig !== null;
  };

  const listener = new Listener(
    config.rpcUrl,
    config.wssUrl,
    async (event: TokenCreateEvent) => {
      if (shuttingDown) return;
      info(
        "New token created: mint=%s deployer=%s",
        shortenAddress(event.mint.toBase58()),
        shortenAddress(event.deployer.toBase58()),
      );
      await executeBuy(event);
    },
    async (buyEvent: DeployerBuyEvent) => {
      if (shuttingDown) return;
      const mintKey = buyEvent.mint.toBase58();

      if (!activePositions.has(mintKey)) {
        return;
      }

      info(
        "Deployer bought! Selling: mint=%s deployer_sol=%.4f",
        shortenAddress(mintKey),
        buyEvent.amountSol,
      );

      await executeSell(buyEvent.mint, "deployer_buy");
    },
    config.deployerBuyWindowMs,
  );

  listener.start();

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    info("Received %s, shutting down gracefully...", signal);

    listener.stop();

    if (monitor.getActiveCount() > 0) {
      info("Closing %d open positions...", monitor.getActiveCount());
      const positions = monitor.getPositions();
      for (const pos of positions) {
        const mintKey = pos.mint.toBase58();
        try {
          if (!activePositions.has(mintKey)) continue;

          const ata = getAssociatedTokenAddressSync(
            pos.mint,
            keypair.publicKey,
            false,
          );
          let tokenBalance: bigint;
          try {
            const tokenAccount = await connection.getTokenAccountBalance(ata);
            tokenBalance = BigInt(
              Math.floor(
                (tokenAccount.value.uiAmount ?? 0) *
                  Math.pow(10, tokenAccount.value.decimals),
              ),
            );
          } catch {
            tokenBalance = pos.tokenBalance;
          }

          if (tokenBalance <= 0n) {
            warn("No tokens for mint=%s", shortenAddress(mintKey));
            activePositions.delete(mintKey);
            continue;
          }

          const { tx: sellTx, estimatedSolOut } = await buildSellTransaction(
            connection,
            keypair,
            pos.mint,
            tokenBalance,
            config.slippageBps,
          );

          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          sellTx.recentBlockhash = blockhash;
          sellTx.sign(keypair);

          await sendBundleAndWait(
            [sellTx],
            config.jitoTipLamports,
            keypair.publicKey,
          );

          const bcState = await fetchBondingCurveState(
            connection,
            pos.bondingCurve,
          );
          const currentPrice = getCurrentPrice(bcState);
          const pnl =
            ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;

          info(
            "SHUTDOWN SELL: mint=%s pnl=%.1f%% sol_out=%.6f",
            shortenAddress(mintKey),
            pnl,
            lamportsToSol(Number(estimatedSolOut)),
          );

          activePositions.delete(mintKey);
        } catch (err) {
          error(
            "Shutdown sell failed for mint=%s: %s",
            shortenAddress(mintKey),
            (err as Error).message,
          );
          activePositions.delete(mintKey);
        }
      }
    }

    monitor.stop();
    info("Shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  info("=== Pump Sniper Bot Ready (Frontrun Mode) ===");
  info(
    "Config: buy=%.4f SOL, tp=%.1fx, sl=%.1fx, time=%ds, max_pos=%d, deployer_window=%ds",
    config.buyAmountSol,
    config.takeProfitMultiplier,
    config.stopLossMultiplier,
    config.timeLimitSeconds,
    config.maxConcurrentSnipes,
    config.deployerBuyWindowMs / 1000,
  );
}

main().catch((err) => {
  error("Fatal error: %s", (err as Error).message);
  console.error(err);
  process.exit(1);
});
