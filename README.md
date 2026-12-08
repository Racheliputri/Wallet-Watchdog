# Wallet Watchdog

> Autonomous Solana wallet monitor for the CoinGecko x Superteam Earn Long Tail Hackathon (Track: AI Agents with CoinGecko Data).

## What it is

Wallet Watchdog is a zero-dependency Node.js (>=22) agent that tracks Solana wallet holdings, detects significant price and PnL movements using CoinGecko market data, records alerts and snapshots, and generates daily markdown briefs with a local web dashboard.

**How it works:** each run (`npm run watch`, or on a schedule) fetches the watched wallets' holdings from CoinGecko (Analyst key) or the Solana RPC, diffs them against the previous snapshot, evaluates alert rules, and writes a dated Markdown brief to `data/briefs/` with every number cited to its source endpoint. **Alert triggers:** a holding moving ≥ `ALERT_MOVE_PCT`% in 24h, a token appearing in or leaving the wallet, a portfolio swing ≥ 10% or ≥ `ALERT_PNL_USD`, a PnL swing ≥ `ALERT_PNL_USD`, and news items about a holding. Alerts dedup within 24h. When a source is unavailable (e.g. no Analyst key), the brief says so explicitly instead of inventing numbers — see "Data Gaps" in every brief.

## Quickstart

Requirements: **Node.js >= 22** (uses built-in Node modules only; no `npm install` needed).

1. Copy the example environment file and configure your watched Solana wallets:

   ```bash
   cp .env.example .env
   ```

2. Edit `.env` and set `WATCH_WALLETS` to one or more comma-separated Solana wallet addresses.

**Demo mode (no key, no real wallet):** `npm run demo` runs one check against the bundled sample holdings in `data/examples/holdings-sample.json` (clearly labelled SAMPLE — example format only, not a real wallet) plus live public market data, and writes a brief to `data/briefs/`. A sample brief looks like this:

```text
# Wallet Watchdog Brief — Demo...1111
## Portfolio Summary — Total Value (USD): $1,685.99
| USDC | 850 | $1.00 | -0.02% | $849.72 |
| SOL  | 12.5 | $60.15 | -4.05% | $751.88 |
## PnL — PnL unavailable — needs CoinGecko Analyst key
## Movers & Alerts — [WARNING] JUP moved -5.71% in 24h
## Market Context — Global Market Cap: $1,737,361,239,523.08
## Data Gaps — lists every unavailable source and why
Data by CoinGecko API
```

## How to run a check

Run a single monitoring pass:

```bash
npm run watch
```

Run in demo mode with bundled example data (no network/API keys required once demo fixtures are added):

```bash
npm run demo
```

CLI flags (`node src/run.js`):

| Flag | Description |
| --- | --- |
| `--wallet <addr>` | Check a specific wallet (repeatable; default: `WATCH_WALLETS` from env). |
| `--demo` | Use the sample holdings fixture + live public market data; never touches a real wallet. |
| `--holdings-file <path>` | Use a JSON holdings snapshot file instead of a live fetch. |
| `--once` | Run once and exit (default behaviour). |

Each run snapshots holdings to `data/` (atomic JSON writes), diffs against the previous snapshot, appends new alerts to the alerts log (deduped within 24h), and writes the brief to `data/briefs/YYYY-MM-DD-<wallet-short>.md` (index in `data/briefs/index.json`). The run exits 0 even when some sources are unavailable (warnings are printed); it exits non-zero only on a config error or when no data source returned anything at all. Solana RPC calls are fail-soft with a 10s timeout: if the RPC is unreachable, the brief records the cross-check as unavailable and continues with CoinGecko data.

## How to run the dashboard

Start the local dashboard server:

```bash
npm start
```

Then open `http://localhost:3000` (or the configured `PORT`).

**Dashboard views:** the landing page shows a status line (brief/alert counts), the latest brief rendered from Markdown (portfolio table, PnL, movers & alerts, news, market context, data gaps, sources), and a brief archive — click any entry to load it. **API endpoints:** `GET /api/briefs` (brief index, newest first), `GET /api/briefs/:filename` (one brief as `{ filename, markdown, html }`), `GET /api/state` (`{ state, alerts, briefs, latestBrief }`). Static assets are served from `public/`. The dashboard never calls CoinGecko directly; it only reads briefs the runner already generated.

## Screenshots

![Wallet Watchdog dashboard — latest brief, alerts and archive](docs/screenshots/dashboard.png)

![Wallet Watchdog dashboard on a narrow screen](docs/screenshots/dashboard-mobile.png)

Screenshots taken in demo mode (`npm run demo`) against the sample holdings fixture.

## Configuration

Configuration is loaded from `process.env` and an optional local `.env` file.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `COINGECKO_API_KEY` | No | _(none)_ | Optional CoinGecko API key. When absent, uses the free keyless CoinGecko public API. |
| `WATCH_WALLETS` | Yes (unless `--demo`) | _(none)_ | Comma-separated list of Solana addresses (base58, 32-44 chars). |
| `ALERT_MOVE_PCT` | No | `5` | Percentage move threshold for triggering alerts. |
| `ALERT_PNL_USD` | No | `100` | USD PnL change threshold for triggering alerts. |
| `DATA_DIR` | No | `./data` | Directory where snapshots, alerts, state, and briefs are stored. |
| `PORT` | No | `3000` | Port for the local dashboard HTTP server. |

## How CoinGecko API is used

`src/coingecko.js` wraps CoinGecko API v3 using Node's built-in `fetch`:

- **Pro vs. keyless mode (`capabilities()`)**:
  - When `COINGECKO_API_KEY` is configured, requests target `https://pro-api.coingecko.com/api/v3` with the `x-cg-pro-api-key` header.
  - When no key is configured, requests fall back to the free keyless public API at `https://api.coingecko.com/api/v3`.
  - Analyst/Pro-only endpoints never throw on HTTP `401` or `403`; instead they return `{ available: false, reason }` so downstream workflows degrade gracefully in keyless or lower-tier modes. All other HTTP errors throw an `Error` containing the endpoint and HTTP status.
- **Endpoints**:
  - `getSimplePrice(ids)` -> `GET /simple/price?ids=...&vs_currencies=usd&include_24hr_change=true&include_market_cap=true`
  - `getGlobal()` -> `GET /global`
  - `getTrending()` -> `GET /search/trending`
  - `getMarketChartRange(coinId, fromUnix, toUnix)` -> `GET /coins/{id}/market_chart/range?vs_currency=usd&from=...&to=...`
  - `getTopGainersLosers()` -> `GET /coins/top_gainers_losers?vs_currency=usd&duration=24h&top_coins=1000` (Pro/Analyst fallback on 401/403)
  - `getOnchainTokenPrice(addresses)` -> `GET /onchain/simple/networks/solana/token_price/{comma-separated}` (Pro/Analyst fallback on 401/403)
  - `getWalletBalances(address)` -> `GET /onchain/wallets/{address}/balances?networks=solana&per_page=100&value_usd_min=1` (Analyst-only fallback on 401/403)
  - `getWalletPnl(address)` -> `GET /onchain/wallets/{address}/pnl?networks=solana` (Analyst-only fallback on 401/403)
  - `getNews({ coinId, perPage })` -> `GET /news` (Analyst-only fallback on 401/403)
  - `getInsights({ perPage })` -> `GET /insights` (Analyst-only fallback on 401/403)
- **Rate-limit safety & caching**:
  - Serializes outgoing requests with a minimum interval of **15 seconds** in keyless mode and **1 second** in pro mode.
  - Retries HTTP `429` responses up to 3 times using exponential backoff (honoring `Retry-After` when present).
  - Enforces a **15-second** timeout per request via `AbortController`.
  - Caches successful responses in memory (**60 seconds** for prices and market endpoints; **5 minutes** for wallet balances, PnL, news, and insights).

**Token price/metadata resolution (`src/run.js` + `src/brief.js`):** holding amounts come from CoinGecko wallet balances (Analyst key) or the Solana RPC token accounts; USD prices and 24h changes come from `GET /simple/price` (keyless) or the balances payload itself. Values are computed as `amount × priceUsd`; when neither a price nor a value is available the holding is shown with `n/a` and listed under "Data Gaps" — never guessed.

## How Solana is used

`src/solana.js` queries the public Solana mainnet JSON-RPC endpoint (`https://api.mainnet-beta.solana.com`, no API key required) with a **15-second** request timeout and **1 automatic retry** on network/timeout errors:

- `validateAddress(address)` — decodes base58 and verifies the public key is exactly 32 bytes.
- `getSolBalance(address)` — calls `getBalance` and returns `{ sol, lamports, source }`.
- `getTokenAccounts(address)` — calls `getTokenAccountsByOwner` with `jsonParsed` encoding for both the SPL Token program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) and Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`), returning `{ mint, amount, decimals, uiAmount }` entries.
- `getRecentActivity(address, limit = 10)` — calls `getSignaturesForAddress` and returns `{ signature, slot, blockTime, err }` entries.

**Mint-to-CoinGecko ID mapping (`KNOWN_SOLANA_MINTS` in `src/run.js`):** when holdings come from the Solana RPC (raw mint addresses), well-known mints are mapped to symbols and CoinGecko IDs (SOL, USDC, USDT, JUP, BONK, WIF, PYTH, JTO, ...). Unknown mints keep their mint address as identifier and are priced via the onchain token-price endpoint when available; unmapped, unpriced holdings are shown as `n/a`, never invented.

## Project structure

```text
wallet-watchdog/
├── .env.example
├── .gitignore
├── LICENSE
├── README.md
├── package.json
├── data/
│   └── examples/
│       ├── .gitkeep
│       └── holdings-sample.json  # SAMPLE fixture for --demo (not a real wallet)
├── public/
│   └── .gitkeep
├── src/
│   ├── alerts.js      # Alert rules + 24h dedup (pure functions)
│   ├── brief.js       # Deterministic Markdown brief generator (every number cited)
│   ├── coingecko.js   # CoinGecko v3 client (pro/keyless, throttle, cache, 429 retry)
│   ├── config.js      # Env/.env loader and validation
│   ├── run.js         # CLI runner: fetch -> diff -> alerts -> brief (fail-soft)
│   ├── solana.js      # Solana public JSON-RPC client (balances, SPL/Token-2022, activity)
│   └── store.js       # Atomic JSON/markdown file store under DATA_DIR
└── test/
    ├── alerts.test.js     # Alert rules + dedup (no network)
    ├── brief.test.js      # Brief sections, sources, gaps (no network)
    ├── coingecko.test.js  # CoinGecko client unit and live tests
    ├── smoke.test.js      # Config defaults and smoke tests
    └── solana.test.js     # Solana RPC unit and live tests
```

<!-- TODO(M4-M5): Add dashboard server module (M4) to the tree once built. -->

## Attribution

Data by CoinGecko API
