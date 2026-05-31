import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  Transaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { solToLamports, error } from "./utils";

export const PUMP_FUN_PROGRAM_ID = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
);

export const PUMP_GLOBAL = new PublicKey(
  "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf",
);

export const PUMP_FEE_RECIPIENT = new PublicKey(
  "CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM",
);

export const PUMP_EVENT_AUTHORITY = new PublicKey(
  "Ce6TQqeHC1p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1",
);

const BUY_DISCRIMINATOR = Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]);
const SELL_DISCRIMINATOR = Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]);

export function getBondingCurvePDA(mint: PublicKey): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), mint.toBuffer()],
    PUMP_FUN_PROGRAM_ID,
  );
  return pda;
}

export function getAssociatedBondingCurvePDA(
  bondingCurve: PublicKey,
  mint: PublicKey,
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [bondingCurve.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return pda;
}

export interface BondingCurveState {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
}

export function parseBondingCurveState(data: Buffer): BondingCurveState {
  let offset = 8;
  const virtualTokenReserves = data.readBigUInt64LE(offset);
  offset += 8;
  const virtualSolReserves = data.readBigUInt64LE(offset);
  offset += 8;
  const realTokenReserves = data.readBigUInt64LE(offset);
  offset += 8;
  const realSolReserves = data.readBigUInt64LE(offset);
  offset += 8;
  const tokenTotalSupply = data.readBigUInt64LE(offset);
  offset += 8;
  const complete = data.readUInt8(offset) === 1;

  return {
    virtualTokenReserves,
    virtualSolReserves,
    realTokenReserves,
    realSolReserves,
    tokenTotalSupply,
    complete,
  };
}

export async function fetchBondingCurveState(
  connection: Connection,
  bondingCurve: PublicKey,
): Promise<BondingCurveState> {
  const accountInfo = await connection.getAccountInfo(bondingCurve);
  if (!accountInfo) {
    throw new Error(`Bonding curve account not found: ${bondingCurve.toBase58()}`);
  }
  return parseBondingCurveState(accountInfo.data);
}

export function getCurrentPrice(bcState: BondingCurveState): number {
  const vsr = Number(bcState.virtualSolReserves);
  const vtr = Number(bcState.virtualTokenReserves);
  if (vtr === 0) return 0;
  return vsr / vtr;
}

export function calculateTokenAmountOut(
  solAmount: bigint,
  bcState: BondingCurveState,
): bigint {
  const vtr = bcState.virtualTokenReserves;
  const vsr = bcState.virtualSolReserves;
  if (vtr === 0n || vsr === 0n) return 0n;

  const k = vtr * vsr;
  const newVsr = vsr + solAmount;
  const newVtr = k / newVsr;
  const tokensOut = vtr - newVtr;
  return tokensOut > 0n ? tokensOut : 0n;
}

export function calculateSolAmountOut(
  tokenAmount: bigint,
  bcState: BondingCurveState,
): bigint {
  const vtr = bcState.virtualTokenReserves;
  const vsr = bcState.virtualSolReserves;
  if (vtr === 0n || vsr === 0n) return 0n;

  const k = vtr * vsr;
  const newVtr = vtr + tokenAmount;
  const newVsr = k / newVtr;
  const solOut = vsr - newVsr;
  return solOut > 0n ? solOut : 0n;
}

export function buildBuyInstruction(
  buyer: PublicKey,
  mint: PublicKey,
  tokenAmount: bigint,
  maxSolCost: bigint,
): TransactionInstruction {
  const bondingCurve = getBondingCurvePDA(mint);
  const associatedBondingCurve = getAssociatedBondingCurvePDA(bondingCurve, mint);
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer, false);

  const data = Buffer.alloc(24);
  BUY_DISCRIMINATOR.copy(data, 0);
  data.writeBigUInt64LE(tokenAmount, 8);
  data.writeBigUInt64LE(maxSolCost, 16);

  const keys = [
    { pubkey: PUMP_GLOBAL, isSigner: false, isWritable: false },
    { pubkey: PUMP_FEE_RECIPIENT, isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: bondingCurve, isSigner: false, isWritable: true },
    { pubkey: associatedBondingCurve, isSigner: false, isWritable: true },
    { pubkey: buyerAta, isSigner: false, isWritable: true },
    { pubkey: buyer, isSigner: true, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: PUMP_EVENT_AUTHORITY, isSigner: false, isWritable: false },
    { pubkey: PUMP_FUN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];

  return new TransactionInstruction({
    programId: PUMP_FUN_PROGRAM_ID,
    keys,
    data,
  });
}

export function buildSellInstruction(
  seller: PublicKey,
  mint: PublicKey,
  tokenAmount: bigint,
  minSolOutput: bigint,
): TransactionInstruction {
  const bondingCurve = getBondingCurvePDA(mint);
  const associatedBondingCurve = getAssociatedBondingCurvePDA(bondingCurve, mint);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller, false);

  const data = Buffer.alloc(24);
  SELL_DISCRIMINATOR.copy(data, 0);
  data.writeBigUInt64LE(tokenAmount, 8);
  data.writeBigUInt64LE(minSolOutput, 16);

  const keys = [
    { pubkey: PUMP_GLOBAL, isSigner: false, isWritable: false },
    { pubkey: PUMP_FEE_RECIPIENT, isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: bondingCurve, isSigner: false, isWritable: true },
    { pubkey: associatedBondingCurve, isSigner: false, isWritable: true },
    { pubkey: sellerAta, isSigner: false, isWritable: true },
    { pubkey: seller, isSigner: true, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: PUMP_EVENT_AUTHORITY, isSigner: false, isWritable: false },
    { pubkey: PUMP_FUN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];

  return new TransactionInstruction({
    programId: PUMP_FUN_PROGRAM_ID,
    keys,
    data,
  });
}

export async function buildBuyTransaction(
  connection: Connection,
  buyer: Keypair,
  mint: PublicKey,
  buyAmountSol: number,
  slippageBps: number,
): Promise<{ tx: Transaction; bondingCurve: PublicKey; estimatedTokens: bigint }> {
  const bondingCurve = getBondingCurvePDA(mint);
  const bcState = await fetchBondingCurveState(connection, bondingCurve);

  const solLamports = solToLamports(buyAmountSol);
  const solAmount = BigInt(solLamports);

  const estimatedTokens = calculateTokenAmountOut(solAmount, bcState);
  if (estimatedTokens === 0n) {
    throw new Error("Estimated token output is 0; bonding curve may be depleted");
  }

  const slippageFactor = 1 - slippageBps / 10000;
  const maxSolCost = BigInt(Math.floor(solLamports / slippageFactor));

  const buyIx = buildBuyInstruction(
    buyer.publicKey,
    mint,
    estimatedTokens,
    maxSolCost,
  );

  const tx = new Transaction().add(buyIx);
  tx.feePayer = buyer.publicKey;

  return { tx, bondingCurve, estimatedTokens };
}

export async function buildSellTransaction(
  connection: Connection,
  seller: Keypair,
  mint: PublicKey,
  tokenAmount: bigint,
  slippageBps: number,
): Promise<{ tx: Transaction; bondingCurve: PublicKey; estimatedSolOut: bigint }> {
  const bondingCurve = getBondingCurvePDA(mint);
  const bcState = await fetchBondingCurveState(connection, bondingCurve);

  const estimatedSolOut = calculateSolAmountOut(tokenAmount, bcState);
  if (estimatedSolOut === 0n) {
    throw new Error("Estimated SOL output is 0");
  }

  const slippageFactor = 1 - slippageBps / 10000;
  const minSolOutput = BigInt(
    Math.floor(Number(estimatedSolOut) * slippageFactor),
  );

  const sellIx = buildSellInstruction(
    seller.publicKey,
    mint,
    tokenAmount,
    minSolOutput,
  );

  const tx = new Transaction().add(sellIx);
  tx.feePayer = seller.publicKey;

  return { tx, bondingCurve, estimatedSolOut };
}
