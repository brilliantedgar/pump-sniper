import dotenv from "dotenv";
import { existsSync } from "fs";
import { resolve } from "path";

dotenv.config({ path: resolve(__dirname, "..", ".env") });

function required(name: string): string {
  const val = process.env[name];
  if (!val || val.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

function optionalNumber(name: string, fallback: number): number {
  const val = process.env[name];
  if (!val || val.trim() === "") return fallback;
  const n = Number(val);
  if (isNaN(n)) {
    throw new Error(`Environment variable ${name} must be a valid number, got: ${val}`);
  }
  return n;
}

function requiredUrl(name: string): string {
  const val = required(name);
  try {
    new URL(val);
  } catch {
    throw new Error(`Environment variable ${name} must be a valid URL, got: ${val}`);
  }
  return val;
}

export interface SniperConfig {
  rpcUrl: string;
  wssUrl: string;
  privateKey: string;
  buyAmountSol: number;
  takeProfitMultiplier: number;
  stopLossMultiplier: number;
  timeLimitSeconds: number;
  jitoTipLamports: number;
  maxConcurrentSnipes: number;
  deployerBuyWindowMs: number;
  minDeployerBuySol: number;
  slippageBps: number;
}

export function loadConfig(): SniperConfig {
  const rpcUrl = requiredUrl("RPC_URL");
  const wssUrl = requiredUrl("WSS_URL");
  const privateKey = required("PRIVATE_KEY");

  if (privateKey.length < 32) {
    throw new Error("PRIVATE_KEY appears too short to be a valid key");
  }

  const buyAmountSol = optionalNumber("BUY_AMOUNT_SOL", 0.1);
  if (buyAmountSol <= 0) {
    throw new Error("BUY_AMOUNT_SOL must be greater than 0");
  }

  const takeProfitMultiplier = optionalNumber("TAKE_PROFIT_MULTIPLIER", 2.0);
  if (takeProfitMultiplier <= 1.0) {
    throw new Error("TAKE_PROFIT_MULTIPLIER must be greater than 1.0");
  }

  const stopLossMultiplier = optionalNumber("STOP_LOSS_MULTIPLIER", 0.7);
  if (stopLossMultiplier <= 0 || stopLossMultiplier >= 1.0) {
    throw new Error("STOP_LOSS_MULTIPLIER must be between 0 and 1.0 (exclusive)");
  }

  const timeLimitSeconds = optionalNumber("TIME_LIMIT_SECONDS", 300);
  if (timeLimitSeconds <= 0) {
    throw new Error("TIME_LIMIT_SECONDS must be greater than 0");
  }

  const jitoTipLamports = optionalNumber("JITO_TIP_LAMPORTS", 100000);
  if (jitoTipLamports <= 0) {
    throw new Error("JITO_TIP_LAMPORTS must be greater than 0");
  }

  const maxConcurrentSnipes = optionalNumber("MAX_CONCURRENT_SNIPES", 3);
  if (maxConcurrentSnipes < 1) {
    throw new Error("MAX_CONCURRENT_SNIPES must be at least 1");
  }

  const deployerBuyWindowMs = optionalNumber("DEPLOYER_BUY_WINDOW_MS", 30000);
  if (deployerBuyWindowMs <= 0) {
    throw new Error("DEPLOYER_BUY_WINDOW_MS must be greater than 0");
  }

  const minDeployerBuySol = optionalNumber("MIN_DEPLOYER_BUY_SOL", 0.5);
  if (minDeployerBuySol <= 0) {
    throw new Error("MIN_DEPLOYER_BUY_SOL must be greater than 0");
  }

  const slippageBps = optionalNumber("SLIPPAGE_BPS", 1000);
  if (slippageBps < 0 || slippageBps > 10000) {
    throw new Error("SLIPPAGE_BPS must be between 0 and 10000");
  }

  return {
    rpcUrl,
    wssUrl,
    privateKey,
    buyAmountSol,
    takeProfitMultiplier,
    stopLossMultiplier,
    timeLimitSeconds,
    jitoTipLamports,
    maxConcurrentSnipes,
    deployerBuyWindowMs,
    minDeployerBuySol,
    slippageBps,
  };
}
