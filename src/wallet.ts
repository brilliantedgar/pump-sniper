import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { SniperConfig } from "./config";
import { info, error, lamportsToSol } from "./utils";

export function loadKeypair(privateKeyBase58: string): Keypair {
  try {
    const secretKey = bs58.decode(privateKeyBase58);
    const keypair = Keypair.fromSecretKey(secretKey);
    info(
      "Wallet loaded: %s (balance check skipped until RPC connected)",
      keypair.publicKey.toBase58(),
    );
    return keypair;
  } catch (err) {
    throw new Error(
      `Failed to load private key: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function checkBalance(
  connection: Connection,
  publicKey: PublicKey,
  minSol: number,
): Promise<number> {
  let balance: number;

  try {
    const lamports = await connection.getBalance(publicKey);
    balance = lamportsToSol(lamports);
    info("Wallet balance: %.4f SOL", balance);
  } catch (err) {
    error("Failed to fetch wallet balance: %s", (err as Error).message);
    throw err;
  }

  if (balance < minSol) {
    throw new Error(
      `Insufficient SOL balance: have ${balance.toFixed(4)} SOL, need at least ${minSol.toFixed(4)} SOL`,
    );
  }

  return balance;
}

export async function getBalance(
  connection: Connection,
  publicKey: PublicKey,
): Promise<number> {
  const lamports = await connection.getBalance(publicKey);
  return lamportsToSol(lamports);
}
