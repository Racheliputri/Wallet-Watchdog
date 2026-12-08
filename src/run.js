import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluateAlerts } from './alerts.js';
import { formatUsd, generateBrief, shortWallet } from './brief.js';
import { createCoinGeckoClient } from './coingecko.js';
import { SOLANA_RPC_URL, createSolanaClient, validateAddress } from './solana.js';
import { createStore } from './store.js';

export const SOLANA_RPC_TIMEOUT_MS = 10_000;
const SOLANA_CLIENT_ATTEMPT_TIMEOUT_MS = 4_500;
const SAMPLE_HOLDINGS_PATH = path.resolve(process.cwd(), 'data', 'examples', 'holdings-sample.json');

/**
 * Well-known Solana mint addresses mapped to token metadata and CoinGecko IDs.
 * Used to enrich Solana RPC token accounts when CoinGecko wallet balances are unavailable.
 */
export const KNOWN_SOLANA_MINTS = Object.freeze({
  So11111111111111111111111111111111111111112: {
    symbol: 'SOL',
    name: 'Solana',
    coinId: 'solana',
  },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: {
    symbol: 'USDC',
    name: 'USD Coin',
    coinId: 'usd-coin',
  },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: {
    symbol: 'USDT',
    name: 'Tether',
    coinId: 'tether',
  },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: {
    symbol: 'JUP',
    name: 'Jupiter',
    coinId: 'jupiter-exchange-solana',
  },
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: {
    symbol: 'BONK',
    name: 'Bonk',
    coinId: 'bonk',
  },
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: {
    symbol: 'WIF',
    name: 'dogwifhat',
    coinId: 'dogwifcoin',
  },
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: {
    symbol: 'PYTH',
    name: 'Pyth Network',
    coinId: 'pyth-network',
  },
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: {
    symbol: 'JTO',
    name: 'Jito',
    coinId: 'jito-governance-token',
  },
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: {
    symbol: 'JITOSOL',
    name: 'Jito Staked SOL',
    coinId: 'jito-staked-sol',
  },
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: {
    symbol: 'MSOL',
    name: 'Marinade Staked SOL',
    coinId: 'msol',
  },
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': {
    symbol: 'RAY',
    name: 'Raydium',
    coinId: 'raydium',
  },
  orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE: {
    symbol: 'ORCA',
    name: 'Orca',
    coinId: 'orca',
  },
});

/**
 * Parse CLI flags for src/run.js.
 *
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const wallets = [];
  let demo = false;
  let holdingsFile = null;
  let once = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--demo') {
      demo = true;
    } else if (arg === '--once') {
      once = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--wallet') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --wallet');
      }
      wallets.push(value.trim());
      i += 1;
    } else if (arg.startsWith('--wallet=')) {
      const value = arg.slice('--wallet='.length).trim();
      if (!value) {
        throw new Error('Missing value for --wallet');
      }
      wallets.push(value);
    } else if (arg === '--holdings-file') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --holdings-file');
      }
      holdingsFile = value.trim();
      i += 1;
    } else if (arg.startsWith('--holdings-file=')) {
      const value = arg.slice('--holdings-file='.length).trim();
      if (!value) {
        throw new Error('Missing value for --holdings-file');
      }
      holdingsFile = value;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  return {
    wallets,
    demo,
    holdingsFile,
    once: once || true,
    help,
  };
}

/**
 * Print CLI usage instructions.
 */
function printUsage() {
  console.log(
    [
      'Usage: node src/run.js [options]',
      '',
      'Options:',
      '  --wallet <addr>        Solana wallet address to monitor (repeatable; defaults to WATCH_WALLETS)',
      '  --demo                 Use data/examples/holdings-sample.json + live market fetches',
      '  --holdings-file <path> Use a local JSON holdings file instead of live wallet balance fetch',
      '  --once                 Run a single monitoring pass and exit (default)',
      '  -h, --help             Show this help message',
    ].join('\n')
  );
}

/**
 * Wrap a promise with a hard timeout so slow/hung network calls fail fast and soft.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
export function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Load a JSON holdings fixture file (from --demo or --holdings-file).
 *
 * @param {string} filePath
 */
async function readHoldingsFile(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  const raw = await fs.readFile(resolved, 'utf8');
  const parsed = JSON.parse(raw);
  const holdingsRaw = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.holdings)
      ? parsed.holdings
      : null;

  if (!holdingsRaw) {
    throw new Error(`Holdings file ${filePath} must contain a "holdings" array`);
  }

  const label = path.basename(resolved);
  const holdings = holdingsRaw.map((entry) => ({
    symbol: entry.symbol ?? entry.coinId ?? entry.mint ?? 'UNKNOWN',
    name: entry.name ?? null,
    mint: entry.mint ?? null,
    coinId: entry.coinId ?? entry.coin_id ?? KNOWN_SOLANA_MINTS[entry.mint]?.coinId ?? null,
    decimals: entry.decimals ?? null,
    amount: Number(entry.amount ?? entry.uiAmount ?? 0),
    priceUsd: entry.priceUsd !== undefined ? Number(entry.priceUsd) : null,
    change24hPct: entry.change24hPct !== undefined ? Number(entry.change24hPct) : null,
    valueUsd: entry.valueUsd !== undefined ? Number(entry.valueUsd) : null,
    source: entry.source ?? label,
  }));

  return {
    filePath: resolved,
    label,
    wallet: typeof parsed?.wallet === 'string' && parsed.wallet.trim() !== ''
      ? parsed.wallet.trim()
      : null,
    holdings,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Load runtime config from src/config.js, allowing CLI --wallet / --holdings-file
 * to satisfy WATCH_WALLETS when WATCH_WALLETS is unset in env/.env.
 *
 * @param {ReturnType<typeof parseCliArgs>} cli
 * @param {string | null} fixtureWallet
 */
async function loadRuntimeConfig(cli, fixtureWallet) {
  try {
    const mod = await import('./config.js');
    return mod.default;
  } catch (err) {
    const fallbackWallets = cli.wallets.length > 0
      ? cli.wallets
      : fixtureWallet
        ? [fixtureWallet]
        : [];
    const isMissingWalletsOnly =
      err instanceof Error &&
      err.message.includes('Missing required environment variables: WATCH_WALLETS') &&
      !err.message.includes('Configuration errors:') &&
      fallbackWallets.length > 0;

    if (!isMissingWalletsOnly) {
      throw err;
    }

    const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'WATCH_WALLETS');
    const prevEnv = process.env.WATCH_WALLETS;
    try {
      process.env.WATCH_WALLETS = fallbackWallets.join(',');
      const mod = await import(`./config.js?cli=${Date.now()}`);
      return mod.default;
    } finally {
      if (hadEnv) {
        process.env.WATCH_WALLETS = prevEnv;
      } else {
        delete process.env.WATCH_WALLETS;
      }
    }
  }
}

/**
 * Parse CoinGecko /onchain/wallets/{addr}/balances payload into normalized holdings.
 *
 * @param {Record<string, any>} payload
 * @param {string} endpoint
 */
function parseCoinGeckoBalances(payload, endpoint) {
  const rawList = Array.isArray(payload?.data?.balances)
    ? payload.data.balances
    : Array.isArray(payload?.balances)
      ? payload.balances
      : Array.isArray(payload?.data)
        ? payload.data
        : [];

  return rawList
    .map((item) => {
      const attrs = item?.attributes ?? item ?? {};
      const mint = attrs.token_address ?? attrs.address ?? attrs.mint ?? null;
      const known = mint ? KNOWN_SOLANA_MINTS[mint] : null;
      const symbol = String(attrs.symbol ?? known?.symbol ?? mint ?? 'UNKNOWN').trim();
      const coinId = attrs.coin_id ?? attrs.coingecko_coin_id ?? known?.coinId ?? null;
      const amount = Number(attrs.balance ?? attrs.amount ?? attrs.ui_amount ?? 0);
      const priceUsd =
        attrs.price_usd !== undefined && attrs.price_usd !== null ? Number(attrs.price_usd) : null;
      const valueUsd =
        attrs.value_usd !== undefined && attrs.value_usd !== null ? Number(attrs.value_usd) : null;
      const change24hPct =
        attrs.price_change_percentage_24h !== undefined &&
        attrs.price_change_percentage_24h !== null
          ? Number(attrs.price_change_percentage_24h)
          : null;

      return {
        symbol,
        name: attrs.name ?? known?.name ?? null,
        mint,
        coinId,
        amount,
        priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
        change24hPct: Number.isFinite(change24hPct) ? change24hPct : null,
        valueUsd: Number.isFinite(valueUsd) ? valueUsd : null,
        source: endpoint,
      };
    })
    .filter((h) => Number.isFinite(h.amount) && h.amount > 0);
}

/**
 * Build holdings list from Solana RPC getSolBalance + getTokenAccounts responses.
 *
 * @param {{ sol: number, source: { method: string } } | null} solBalance
 * @param {Array<{ mint: string, uiAmount: number | null, amount: string, decimals: number }> | null} tokenAccounts
 */
function parseSolanaRpcHoldings(solBalance, tokenAccounts) {
  const holdings = [];

  if (solBalance && Number.isFinite(solBalance.sol) && solBalance.sol > 0) {
    holdings.push({
      symbol: 'SOL',
      name: 'Solana',
      mint: 'So11111111111111111111111111111111111111112',
      coinId: 'solana',
      decimals: 9,
      amount: solBalance.sol,
      priceUsd: null,
      change24hPct: null,
      valueUsd: null,
      source: `${SOLANA_RPC_URL} (${solBalance.source?.method ?? 'getBalance'})`,
    });
  }

  if (Array.isArray(tokenAccounts)) {
    const byMint = new Map();
    for (const acct of tokenAccounts) {
      const uiAmount =
        typeof acct.uiAmount === 'number'
          ? acct.uiAmount
          : Number(acct.amount ?? 0) / 10 ** Number(acct.decimals ?? 0);
      if (!Number.isFinite(uiAmount) || uiAmount <= 0) {
        continue;
      }
      const existing = byMint.get(acct.mint) ?? 0;
      byMint.set(acct.mint, existing + uiAmount);
    }

    for (const [mint, amount] of byMint.entries()) {
      const known = KNOWN_SOLANA_MINTS[mint];
      holdings.push({
        symbol: known?.symbol ?? `${mint.slice(0, 4)}...${mint.slice(-4)}`,
        name: known?.name ?? null,
        mint,
        coinId: known?.coinId ?? null,
        amount,
        priceUsd: null,
        change24hPct: null,
        valueUsd: null,
        source: `${SOLANA_RPC_URL} (getTokenAccountsByOwner)`,
      });
    }
  }

  return holdings;
}

/**
 * Parse a news published timestamp into Unix seconds.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
function toUnixSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      return Math.floor(ms / 1000);
    }
  }
  return null;
}

/**
 * Enrich holdings with USD prices and 24h changes from CoinGecko simple/price
 * (and optional onchain token_price when Pro key is present).
 *
 * @param {Array<Record<string, any>>} holdings
 * @param {Record<string, any> | null} priceMap
 * @param {string | null} priceEndpoint
 */
function enrichHoldingsWithPrices(holdings, priceMap, priceEndpoint) {
  let hasPriceValue = false;
  const enriched = holdings.map((h) => {
    const copy = { ...h };
    const priceEntry = copy.coinId && priceMap ? priceMap[copy.coinId] : null;
    if (priceEntry && typeof priceEntry.usd === 'number' && Number.isFinite(priceEntry.usd)) {
      copy.priceUsd = priceEntry.usd;
      copy.change24hPct =
        typeof priceEntry.usd_24h_change === 'number' && Number.isFinite(priceEntry.usd_24h_change)
          ? priceEntry.usd_24h_change
          : copy.change24hPct;
      copy.valueUsd = copy.amount * priceEntry.usd;
      copy.priceSource = priceEndpoint ?? '/simple/price';
    } else if (copy.valueUsd === null && copy.priceUsd !== null) {
      copy.valueUsd = copy.amount * copy.priceUsd;
    }
    if (copy.valueUsd !== null && Number.isFinite(copy.valueUsd)) {
      hasPriceValue = true;
    }
    return copy;
  });

  const totalValueUsd =
    enriched.length === 0
      ? 0
      : hasPriceValue
        ? enriched.reduce((sum, h) => sum + (Number.isFinite(h.valueUsd) ? h.valueUsd : 0), 0)
        : null;

  return { holdings: enriched, totalValueUsd };
}

/**
 * Execute a CoinGecko call fail-soft, tracking source metadata and data gaps.
 *
 * @param {string} endpointLabel
 * @param {boolean} supportedInMode
 * @param {() => Promise<any>} fn
 * @param {Array<Record<string, any>>} sources
 * @param {(msg: string) => void} warn
 */
async function callCoinGeckoFailSoft(endpointLabel, supportedInMode, fn, sources, warn) {
  const attemptedAt = new Date().toISOString();
  if (!supportedInMode) {
    const reason = `Endpoint ${endpointLabel} requires a CoinGecko Analyst/Pro API key (running in keyless mode)`;
    sources.push({
      endpoint: endpointLabel,
      fetchedAt: null,
      available: false,
      reason,
    });
    return { ok: false, data: { available: false, reason } };
  }

  try {
    const res = await fn();
    if (res && res.available === false) {
      sources.push({
        endpoint: endpointLabel,
        fetchedAt: attemptedAt,
        available: false,
        reason: res.reason || 'Unavailable',
      });
      warn(`CoinGecko ${endpointLabel} unavailable: ${res.reason}`);
      return { ok: false, data: res };
    }
    sources.push({
      endpoint: res?.source?.endpoint ?? endpointLabel,
      fetchedAt: res?.source?.fetchedAt ?? attemptedAt,
      available: true,
    });
    return { ok: true, data: res };
  } catch (err) {
    const reason = err?.message || String(err);
    sources.push({
      endpoint: endpointLabel,
      fetchedAt: attemptedAt,
      available: false,
      reason,
    });
    warn(`CoinGecko ${endpointLabel} failed: ${reason}`);
    return { ok: false, data: { available: false, reason } };
  }
}

/**
 * Execute one monitoring pass for a single Solana wallet.
 *
 * @param {{
 *   wallet: string,
 *   fixture: Awaited<ReturnType<typeof readHoldingsFile>> | null,
 *   demo: boolean,
 *   config: Record<string, any>,
 *   cgClient: ReturnType<typeof createCoinGeckoClient>,
 *   solanaClient: ReturnType<typeof createSolanaClient>,
 *   store: ReturnType<typeof createStore>,
 *   warn?: (msg: string) => void,
 *   nowIso?: string
 * }} params
 */
export async function runWalletCheck({
  wallet,
  fixture,
  demo,
  config,
  cgClient,
  solanaClient,
  store,
  warn = (msg) => console.warn(`[warn] ${msg}`),
  nowIso = new Date().toISOString(),
}) {
  if (!validateAddress(wallet)) {
    throw new Error(`Invalid Solana wallet address: "${wallet}"`);
  }

  const caps = cgClient.capabilities();
  const sources = [];
  let successfulLiveSources = 0;

  let baseHoldings = [];
  let recentActivity = [];
  let pnlResult = null;

  if (fixture) {
    baseHoldings = fixture.holdings;
    sources.push({
      endpoint: demo ? 'fixture:data/examples/holdings-sample.json' : `fixture:${fixture.label}`,
      fetchedAt: fixture.fetchedAt,
      available: true,
    });

    // Still check PnL availability (without burning keyless throttle)
    const pnlCall = await callCoinGeckoFailSoft(
      `/onchain/wallets/${wallet}/pnl?networks=solana`,
      caps.endpointGroups.onchainWallets,
      () => cgClient.getWalletPnl(wallet),
      sources,
      warn
    );
    pnlResult = pnlCall.data;
    if (pnlCall.ok) {
      successfulLiveSources += 1;
    }
  } else {
    // 1. CoinGecko wallet balances + PnL (Analyst-only; fail-soft)
    const cgBalancesCall = await callCoinGeckoFailSoft(
      `/onchain/wallets/${wallet}/balances?networks=solana&per_page=100&value_usd_min=1`,
      caps.endpointGroups.onchainWallets,
      () => cgClient.getWalletBalances(wallet),
      sources,
      warn
    );
    if (cgBalancesCall.ok) {
      successfulLiveSources += 1;
      baseHoldings = parseCoinGeckoBalances(
        cgBalancesCall.data.data,
        cgBalancesCall.data.source?.endpoint ?? `/onchain/wallets/${wallet}/balances`
      );
    }

    const cgPnlCall = await callCoinGeckoFailSoft(
      `/onchain/wallets/${wallet}/pnl?networks=solana`,
      caps.endpointGroups.onchainWallets,
      () => cgClient.getWalletPnl(wallet),
      sources,
      warn
    );
    pnlResult = cgPnlCall.data;
    if (cgPnlCall.ok) {
      successfulLiveSources += 1;
    }

    // 2. Solana RPC balance, token accounts, recent activity (10s fail-soft timeout)
    const solanaChecks = await Promise.allSettled([
      withTimeout(
        solanaClient.getSolBalance(wallet),
        SOLANA_RPC_TIMEOUT_MS,
        'Solana RPC getBalance'
      ),
      withTimeout(
        solanaClient.getTokenAccounts(wallet),
        SOLANA_RPC_TIMEOUT_MS,
        'Solana RPC getTokenAccountsByOwner'
      ),
      withTimeout(
        solanaClient.getRecentActivity(wallet, 10),
        SOLANA_RPC_TIMEOUT_MS,
        'Solana RPC getSignaturesForAddress'
      ),
    ]);

    const rpcTime = new Date().toISOString();
    const [balRes, tokRes, actRes] = solanaChecks;

    let solBalance = null;
    if (balRes.status === 'fulfilled') {
      solBalance = balRes.value;
      successfulLiveSources += 1;
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getBalance)`,
        fetchedAt: solBalance.source?.fetchedAt ?? rpcTime,
        available: true,
      });
    } else {
      const reason = balRes.reason?.message || String(balRes.reason);
      warn(`Solana RPC getBalance unavailable for ${shortWallet(wallet)}: ${reason}`);
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getBalance)`,
        fetchedAt: rpcTime,
        available: false,
        reason,
      });
    }

    let tokenAccounts = null;
    if (tokRes.status === 'fulfilled') {
      tokenAccounts = tokRes.value;
      successfulLiveSources += 1;
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getTokenAccountsByOwner)`,
        fetchedAt: rpcTime,
        available: true,
      });
    } else {
      const reason = tokRes.reason?.message || String(tokRes.reason);
      warn(`Solana RPC getTokenAccountsByOwner unavailable for ${shortWallet(wallet)}: ${reason}`);
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getTokenAccountsByOwner)`,
        fetchedAt: rpcTime,
        available: false,
        reason,
      });
    }

    if (actRes.status === 'fulfilled') {
      recentActivity = actRes.value;
      successfulLiveSources += 1;
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getSignaturesForAddress)`,
        fetchedAt: rpcTime,
        available: true,
      });
    } else {
      const reason = actRes.reason?.message || String(actRes.reason);
      warn(`Solana RPC getSignaturesForAddress unavailable for ${shortWallet(wallet)}: ${reason}`);
      sources.push({
        endpoint: `${SOLANA_RPC_URL} (getSignaturesForAddress)`,
        fetchedAt: rpcTime,
        available: false,
        reason,
      });
    }

    if (baseHoldings.length === 0 && (solBalance !== null || tokenAccounts !== null)) {
      baseHoldings = parseSolanaRpcHoldings(solBalance, tokenAccounts);
    }
  }

  // 3. CoinGecko simple prices for holding coin IDs
  const coinIds = [
    ...new Set(
      baseHoldings
        .map((h) => h.coinId)
        .filter((id) => typeof id === 'string' && id.trim() !== '')
    ),
  ];

  let pricesResult = null;
  if (coinIds.length > 0) {
    const priceCall = await callCoinGeckoFailSoft(
      `/simple/price?ids=${coinIds.join(',')}`,
      caps.endpointGroups.marketData,
      () => cgClient.getSimplePrice(coinIds),
      sources,
      warn
    );
    if (priceCall.ok) {
      successfulLiveSources += 1;
      pricesResult = priceCall.data;
    } else {
      pricesResult = priceCall.data;
    }
  }

  const { holdings, totalValueUsd } = enrichHoldingsWithPrices(
    baseHoldings,
    pricesResult?.data ?? null,
    pricesResult?.source?.endpoint ?? null
  );

  // 4. Global market data
  const globalCall = await callCoinGeckoFailSoft(
    '/global',
    caps.endpointGroups.marketData,
    () => cgClient.getGlobal(),
    sources,
    warn
  );
  if (globalCall.ok) {
    successfulLiveSources += 1;
  }

  // 5. Top gainers/losers
  const moversCall = await callCoinGeckoFailSoft(
    '/coins/top_gainers_losers?vs_currency=usd&duration=24h&top_coins=1000',
    caps.endpointGroups.topGainersLosers,
    () => cgClient.getTopGainersLosers(),
    sources,
    warn
  );
  if (moversCall.ok) {
    successfulLiveSources += 1;
  }

  // 6. News & insights matched to holdings (+ market_chart/range for matched items)
  const newsCall = await callCoinGeckoFailSoft(
    '/news?per_page=20',
    caps.endpointGroups.newsAndInsights,
    () => cgClient.getNews({ perPage: 20 }),
    sources,
    warn
  );
  if (newsCall.ok) {
    successfulLiveSources += 1;
  }

  let newsForBrief = newsCall.data;
  if (newsCall.ok) {
    const rawItems = Array.isArray(newsCall.data?.data?.data)
      ? newsCall.data.data.data
      : Array.isArray(newsCall.data?.data)
        ? newsCall.data.data
        : [];
    const holdingCoinSet = new Set(coinIds.map((id) => id.toLowerCase()));
    const nowUnix = Math.floor(Date.parse(nowIso) / 1000);
    const enrichedNews = [];

    for (const item of rawItems) {
      const relatedIds = Array.isArray(item?.related_coin_ids) ? item.related_coin_ids : [];
      const matchedCoinId = relatedIds
        .map((id) => String(id ?? '').trim().toLowerCase())
        .find((id) => holdingCoinSet.has(id));

      if (!matchedCoinId) {
        enrichedNews.push(item);
        continue;
      }

      const publishedUnix = toUnixSeconds(
        item.updated_at ?? item.published_at ?? item.created_at
      );
      let priceChangeSinceHeadlinePct = null;
      let priceChangeReason = null;

      if (publishedUnix !== null && publishedUnix < nowUnix) {
        const rangeCall = await callCoinGeckoFailSoft(
          `/coins/${matchedCoinId}/market_chart/range`,
          caps.endpointGroups.marketData,
          () => cgClient.getMarketChartRange(matchedCoinId, publishedUnix, nowUnix),
          sources,
          warn
        );
        if (rangeCall.ok) {
          const pts = rangeCall.data?.data?.prices;
          if (Array.isArray(pts) && pts.length >= 2) {
            const first = Number(pts[0]?.[1]);
            const last = Number(pts[pts.length - 1]?.[1]);
            if (Number.isFinite(first) && Number.isFinite(last) && first > 0) {
              priceChangeSinceHeadlinePct = ((last - first) / first) * 100;
            }
          }
        } else {
          priceChangeReason = rangeCall.data?.reason ?? 'range unavailable';
        }
      }

      enrichedNews.push({
        ...item,
        priceChangeSinceHeadlinePct,
        priceChangeReason,
      });
    }

    newsForBrief = {
      ...newsCall.data,
      items: enrichedNews,
    };
  }

  const insightsCall = await callCoinGeckoFailSoft(
    '/insights?per_page=20',
    caps.endpointGroups.newsAndInsights,
    () => cgClient.getInsights({ perPage: 20 }),
    sources,
    warn
  );
  if (insightsCall.ok) {
    successfulLiveSources += 1;
  }

  // Exit condition check: fail only if NO data source returned anything at all
  if (!fixture && successfulLiveSources === 0) {
    throw new Error(
      `No data source returned any data for wallet ${wallet} (all CoinGecko and Solana RPC calls failed)`
    );
  }

  const snapshot = {
    wallet,
    capturedAt: nowIso,
    totalValueUsd,
    holdings,
    pnl: pnlResult && pnlResult.available !== false ? pnlResult : null,
    recentActivity,
    sources,
  };

  // 7. Load previous snapshot + recent alerts
  const [prevSnapshot, recentAlerts] = await Promise.all([
    store.loadSnapshot(wallet),
    store.loadAlerts(),
  ]);

  // 8. Evaluate alerts
  const alerts = evaluateAlerts({
    snapshot,
    prevSnapshot,
    pnl: pnlResult,
    news: newsForBrief,
    recentAlerts,
    config,
  });

  // 9. Generate brief
  const { markdown, summary } = generateBrief({
    wallet,
    snapshot,
    prevSnapshot,
    pnl: pnlResult,
    news: newsForBrief,
    insights: insightsCall.data,
    globalData: globalCall.data,
    prices: pricesResult,
    movers: moversCall.data,
    alerts,
    sources,
    generatedAt: nowIso,
  });

  // 10. Persist brief, snapshot, alerts
  const savedBrief = await store.saveBrief({
    wallet,
    content: markdown,
    date: summary.dateWib,
    summary,
  });
  await store.saveSnapshot(wallet, snapshot);
  for (const alert of alerts) {
    await store.appendAlert({ ...alert, wallet });
  }

  const relativeBriefPath = path.relative(process.cwd(), savedBrief.filePath);
  const displayPath =
    relativeBriefPath && !relativeBriefPath.startsWith('..')
      ? relativeBriefPath
      : savedBrief.filePath;
  const totalDisplay = totalValueUsd !== null ? formatUsd(totalValueUsd) : 'n/a';

  return {
    wallet,
    walletShort: summary.walletShort,
    totalValueUsd,
    alertsCount: alerts.length,
    briefPath: savedBrief.filePath,
    displayPath,
    summaryLine: `${summary.walletShort} | total: ${totalDisplay} | alerts: ${alerts.length} | brief: ${displayPath}`,
  };
}

/**
 * CLI entry point.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  let cli;
  try {
    cli = parseCliArgs(argv);
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    return 1;
  }

  if (cli.help) {
    printUsage();
    return 0;
  }

  let fixture = null;
  if (cli.demo && cli.holdingsFile) {
    console.error('Configuration error: --demo and --holdings-file cannot be used together');
    return 1;
  }

  if (cli.demo) {
    try {
      fixture = await readHoldingsFile(SAMPLE_HOLDINGS_PATH);
    } catch (err) {
      console.error(`Failed to load demo fixture: ${err.message}`);
      return 1;
    }
  } else if (cli.holdingsFile) {
    try {
      fixture = await readHoldingsFile(cli.holdingsFile);
    } catch (err) {
      console.error(`Failed to load holdings file: ${err.message}`);
      return 1;
    }
  }

  let config;
  try {
    config = await loadRuntimeConfig(cli, fixture?.wallet ?? null);
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  const targetWallets =
    cli.wallets.length > 0
      ? [...new Set(cli.wallets)]
      : config.watchWallets.length > 0
        ? [...config.watchWallets]
        : fixture?.wallet
          ? [fixture.wallet]
          : [];

  if (targetWallets.length === 0) {
    console.error('Configuration error: no target wallets configured or provided via --wallet');
    return 1;
  }

  for (const addr of targetWallets) {
    if (!validateAddress(addr)) {
      console.error(`Configuration error: invalid Solana wallet address "${addr}"`);
      return 1;
    }
  }

  const cgClient = createCoinGeckoClient({ apiKey: config.coingeckoApiKey });
  const solanaClient = createSolanaClient({ timeoutMs: SOLANA_CLIENT_ATTEMPT_TIMEOUT_MS });
  const store = createStore(config.dataDir);
  const nowIso = new Date().toISOString();

  const results = [];
  for (const wallet of targetWallets) {
    try {
      const outcome = await runWalletCheck({
        wallet,
        fixture,
        demo: cli.demo,
        config,
        cgClient,
        solanaClient,
        store,
        nowIso,
      });
      console.log(outcome.summaryLine);
      results.push(outcome);
    } catch (err) {
      console.error(`Run failed for ${wallet}: ${err.message}`);
      return 1;
    }
  }

  const state = await store.loadState();
  await store.saveState({
    ...state,
    lastRunAt: nowIso,
    lastWallets: targetWallets,
    lastRunMode: cli.demo ? 'demo' : cli.holdingsFile ? 'holdings-file' : 'live',
  });

  return results.length > 0 ? 0 : 1;
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const exitCode = await main();
  process.exit(exitCode);
}
