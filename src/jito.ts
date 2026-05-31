import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import bs58 from "bs58";
import { info, warn, error, sleep, retry } from "./utils";

const JITO_BLOCK_ENGINE_URLS = [
  "https://mainnet.block-engine.jito.wtf",
  "https://amsterdam.mainnet.block-engine.jito.wtf",
  "https://frankfurt.mainnet.block-engine.jito.wtf",
  "https://ny.mainnet.block-engine.jito.wtf",
  "https://tokyo.mainnet.block-engine.jito.wtf",
];

const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfRF2nvnev",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf9u1VXV4fpbkue3r6xsy",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyDKyVQ5i3hHjq3G3VmL8z3G3VVqT3z3z3z",
  "ADuUkR4vqLUMWXxW9gh6D6m8obQL4xbyw2bck2m6iV4P",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9TfiJYTxYZHsr3JxTBfVQWWFPQWYgjB4Tavq6KfB",
];

interface JitoResponse {
  jsonrpc: string;
  id: number;
  result?: string;
  error?: { code: number; message: string };
}

function getRandomTipAccount(): PublicKey {
  const idx = Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
  return new PublicKey(JITO_TIP_ACCOUNTS[idx]!);
}

function getRandomBlockEngineUrl(): string {
  const idx = Math.floor(Math.random() * JITO_BLOCK_ENGINE_URLS.length);
  return JITO_BLOCK_ENGINE_URLS[idx]!;
}

async function submitBundleToEndpoint(
  url: string,
  bundle: string[],
): Promise<string> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "sendBundle",
    params: [bundle],
  });

  const response = await fetch(`${url}/api/v1/bundles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Jito HTTP ${response.status}: ${text}`);
  }

  const data = (await response.json()) as JitoResponse;
  if (data.error) {
    throw new Error(`Jito RPC error: ${data.error.message} (code: ${data.error.code})`);
  }
  if (!data.result) {
    throw new Error("Jito returned empty result");
  }

  return data.result;
}

async function getBundleStatus(
  url: string,
  bundleId: string,
): Promise<{ status: string; landedSlot?: number }> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getBundleStatuses",
    params: [[bundleId]],
  });

  const response = await fetch(`${url}/api/v1/bundles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`Jito status HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    result?: { value?: Array<{ confirmation_status?: string; landed_slot_been_processed_on?: number }> };
  };
  const result = data?.result?.value?.[0];
  if (!result) {
    return { status: "unknown" };
  }

  const statusMap: Record<string, string> = {
    Processed: "processed",
    Confirmed: "confirmed",
    Finalized: "landed",
  };

  const status = result.confirmation_status
    ? (statusMap[result.confirmation_status as string] ?? result.confirmation_status)
    : "pending";

  return {
    status,
    landedSlot: result.landed_slot_been_processed_on
      ? result.landed_slot_been_processed_on
      : undefined,
  };
}

export function buildTipInstruction(
  payer: PublicKey,
  tipLamports: number,
): TransactionInstruction {
  const tipAccount = getRandomTipAccount();
  return SystemProgram.transfer({
    fromPubkey: payer,
    toPubkey: tipAccount,
    lamports: tipLamports,
  });
}

export function serializeBundle(
  transactions: Transaction[],
): Buffer[] {
  return transactions.map((tx) => {
    const message = tx.compileMessage();
    const wireBytes = message.serialize();
    return Buffer.from(wireBytes);
  });
}

export function serializeV0Bundle(
  transactions: Transaction[],
): Buffer[] {
  return transactions.map((tx) => {
    return tx.serialize();
  });
}

export async function sendBundle(
  transactions: Transaction[],
  tipLamports: number,
  payer: PublicKey,
): Promise<{ bundleId: string }> {
  const tipIx = buildTipInstruction(payer, tipLamports);
  const tipTx = new Transaction().add(tipIx);
  tipTx.feePayer = payer;

  const allTxs = [...transactions, tipTx];
  const serialized = serializeV0Bundle(allTxs);
  const bundle = serialized.map((buf) => bs58.encode(buf));

  const url = getRandomBlockEngineUrl();
  info("Sending bundle to Jito: %s (%d txns + tip)", url, transactions.length);

  const bundleId = await retry(
    async () => {
      return submitBundleToEndpoint(url, bundle);
    },
    {
      maxAttempts: 3,
      baseDelayMs: 300,
      onRetry: (attempt, err) => {
        warn("Jito bundle submit retry %d/3: %s", attempt, err.message);
      },
    },
  );

  info("Bundle submitted: %s", bundleId);
  return { bundleId };
}

export async function pollBundleStatus(
  bundleId: string,
  timeoutMs: number = 60000,
  pollIntervalMs: number = 2000,
): Promise<{ status: string; landedSlot?: number }> {
  const start = Date.now();
  const url = getRandomBlockEngineUrl();

  while (Date.now() - start < timeoutMs) {
    const result = await getBundleStatus(url, bundleId);

    if (result.status === "landed" || result.status === "finalized") {
      info("Bundle landed in slot %d", result.landedSlot ?? 0);
      return result;
    }

    if (result.status === "failed" || result.status === "dropped") {
      warn("Bundle %s: %s", result.status, bundleId);
      return result;
    }

    await sleep(pollIntervalMs);
  }

  warn("Bundle status poll timed out for %s", bundleId);
  return { status: "timeout" };
}

export async function sendBundleAndWait(
  transactions: Transaction[],
  tipLamports: number,
  payer: PublicKey,
): Promise<string> {
  const { bundleId } = await sendBundle(transactions, tipLamports, payer);
  const result = await pollBundleStatus(bundleId);

  if (result.status === "landed" || result.status === "finalized") {
    return bundleId;
  }

  throw new Error(`Bundle did not land (status: ${result.status})`);
}
