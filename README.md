# Pump Sniper Bot

Production-ready TypeScript sniper bot for pump.fun new token launches. Frontruns the deployer on creation, sells on deployer buy via Jito bundles.

## Strategy

1. **Detect** — WebSocket monitors pump.fun program logs for `Create` instructions
2. **Frontrun** — Immediately buys the token via Jito bundle before the deployer
3. **Exit** — Sells when deployer's first buy is detected, or on TP/SL/time limit

## Prerequisites

- Node.js >= 18
- Helius or QuickNode RPC (WebSocket support required)
- Funded Solana wallet with SOL for buys + fees + Jito tips

## Quick Start

```bash
cd sniper
npm install
cp .env.example .env
# edit .env with your RPC URLs and private key
npm run dev
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `RPC_URL` | — | Helius/QuickNode HTTP RPC endpoint |
| `WSS_URL` | — | WebSocket RPC endpoint |
| `PRIVATE_KEY` | — | Base58-encoded sniper wallet private key |
| `BUY_AMOUNT_SOL` | `0.1` | SOL to spend per snipe |
| `TAKE_PROFIT_MULTIPLIER` | `2.0` | Sell at 2x entry price |
| `STOP_LOSS_MULTIPLIER` | `0.7` | Sell at 70% of entry (-30%) |
| `TIME_LIMIT_SECONDS` | `300` | Force sell after 5 min |
| `JITO_TIP_LAMPORTS` | `100000` | Jito priority tip (0.0001 SOL) |
| `MAX_CONCURRENT_SNIPES` | `3` | Max open positions |
| `DEPLOYER_BUY_WINDOW_MS` | `30000` | Max wait for deployer buy |
| `MIN_DEPLOYER_BUY_SOL` | `0.5` | Ignore deployer buys under 0.5 SOL |
| `SLIPPAGE_BPS` | `1000` | 10% slippage tolerance |

## Architecture

```
src/
├── index.ts       # Orchestrator, concurrency caps, graceful shutdown
├── config.ts      # Env loader with full validation
├── wallet.ts      # Keypair loader, SOL balance checks
├── utils.ts       # Structured logger, retry with exp backoff
├── pumpfun.ts     # PDA derivation, buy/sell ix builders, price calc
├── jito.ts        # Bundle construction, submission, status polling
├── listener.ts    # WebSocket log subscription, deployer buy polling
└── monitor.ts     # Price polling loop, TP/SL/time-limit exit triggers
```

## Exit Triggers

Positions are closed on any of:

1. **Deployer buy detected** — primary exit, sell immediately
2. **Take profit** — price reaches `entry * TAKE_PROFIT_MULTIPLIER`
3. **Stop loss** — price drops to `entry * STOP_LOSS_MULTIPLIER`
4. **Time limit** — position exceeds `TIME_LIMIT_SECONDS`
5. **Shutdown** — SIGINT/SIGTERM closes all positions gracefully

## Safety Features

- Max concurrent positions cap prevents overexposure
- Minimum deployer buy threshold filters low-conviction launches
- Balance check before every snipe
- All errors caught and logged — never crashes silently
- Exponential backoff on RPC retries
- Private key never logged or exposed
- Graceful shutdown sells all positions on exit

## Build

```bash
npm run build   # tsc → dist/
npm start       # node dist/index.js
```
