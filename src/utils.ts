import { format } from "util";

const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 } as const;

let currentLevel: number = LOG_LEVELS.DEBUG;

export function setLogLevel(level: keyof typeof LOG_LEVELS): void {
  currentLevel = LOG_LEVELS[level];
}

function timestamp(): string {
  return new Date().toISOString();
}

function formatMsg(level: string, msg: string, ...args: unknown[]): string {
  const body = args.length > 0 ? format(msg, ...args) : msg;
  return `[${timestamp()}] [${level}] ${body}`;
}

export function debug(msg: string, ...args: unknown[]): void {
  if (currentLevel <= LOG_LEVELS.DEBUG) {
    console.log(formatMsg("DEBUG", msg, ...args));
  }
}

export function info(msg: string, ...args: unknown[]): void {
  if (currentLevel <= LOG_LEVELS.INFO) {
    console.log(formatMsg("INFO", msg, ...args));
  }
}

export function warn(msg: string, ...args: unknown[]): void {
  if (currentLevel <= LOG_LEVELS.WARN) {
    console.warn(formatMsg("WARN", msg, ...args));
  }
}

export function error(msg: string, ...args: unknown[]): void {
  if (currentLevel <= LOG_LEVELS.ERROR) {
    console.error(formatMsg("ERROR", msg, ...args));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    onRetry?: (attempt: number, err: Error) => void;
  } = {},
): Promise<T> {
  const {
    maxAttempts = 5,
    baseDelayMs = 500,
    maxDelayMs = 10000,
    onRetry,
  } = options;

  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === maxAttempts) {
        throw lastError;
      }
      if (onRetry) {
        onRetry(attempt, lastError);
      }
      const delay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);
      const jitter = delay * 0.2 * Math.random();
      await sleep(delay + jitter);
    }
  }

  throw lastError;
}

export function lamportsToSol(lamports: number): number {
  return lamports / 1_000_000_000;
}

export function solToLamports(sol: number): number {
  return Math.floor(sol * 1_000_000_000);
}

export function shortenAddress(address: string, chars = 4): string {
  return `${address.slice(0, chars)}...${address.slice(-chars)}`;
}

export function pnlPercent(entryPrice: number, exitPrice: number): number {
  return ((exitPrice - entryPrice) / entryPrice) * 100;
}
