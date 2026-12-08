import fs from 'node:fs';
import path from 'node:path';

export const PRO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
export const KEYLESS_BASE_URL = 'https://api.coingecko.com/api/v3';

export const KEYLESS_MIN_INTERVAL_MS = 15_000;
export const PRO_MIN_INTERVAL_MS = 1_000;
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RATE_LIMIT_RETRIES = 3;

export const PRICE_CACHE_TTL_MS = 60_000;
export const BALANCE_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 200;

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse COINGECKO_API_KEY from an optional local .env file without mutating process.env.
 *
 * @param {string} [cwd]
 * @returns {string | null}
 */
function readApiKeyFromDotEnv(cwd = process.cwd()) {
  const envPath = path.resolve(cwd, '.env');
  let raw;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    return null;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('export ')) {
      line = line.slice(7).trimStart();
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!ENV_KEY_RE.test(key) || key !== 'COINGECKO_API_KEY') {
      continue;
    }
    let value = line.slice(eqIndex + 1).trim();
    const isDoubleQuoted = value.startsWith('"') && value.endsWith('"') && value.length >= 2;
    const isSingleQuoted = value.startsWith("'") && value.endsWith("'") && value.length >= 2;
    if (isDoubleQuoted || isSingleQuoted) {
      value = value.slice(1, -1);
    } else {
      const inlineComment = value.indexOf(' #');
      if (inlineComment !== -1) {
        value = value.slice(0, inlineComment).trimEnd();
      }
    }
    const trimmed = value.trim();
    return trimmed !== '' ? trimmed : null;
  }

  return null;
}

/**
 * Resolve the configured CoinGecko API key from process.env or local .env.
 *
 * @param {string | null | undefined} [explicitKey]
 * @returns {string | null}
 */
function resolveApiKey(explicitKey) {
  if (explicitKey !== undefined) {
    if (typeof explicitKey === 'string' && explicitKey.trim() !== '') {
      return explicitKey.trim();
    }
    return null;
  }
  const envValue = process.env.COINGECKO_API_KEY;
  if (envValue !== undefined) {
    return envValue.trim() !== '' ? envValue.trim() : null;
  }
  return readApiKeyFromDotEnv();
}

/**
 * Default promise-based sleep helper.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Normalize a comma-separated string or array of identifiers.
 *
 * @param {string | string[]} input
 * @param {string} label
 * @returns {string[]}
 */
function normalizeListInput(input, label) {
  const items = Array.isArray(input)
    ? input.map((item) => String(item ?? '').trim()).filter(Boolean)
    : typeof input === 'string'
      ? input
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];

  if (items.length === 0) {
    throw new Error(`${label} must be a non-empty string or array of strings`);
  }
  return items;
}

/**
 * Parse optional Retry-After header (seconds) into milliseconds.
 *
 * @param {Headers | Record<string, string> | undefined} headers
 * @returns {number}
 */
function parseRetryAfterMs(headers) {
  if (!headers) {
    return 0;
  }
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] ?? headers['Retry-After'];
  if (!raw) {
    return 0;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  return 0;
}

/**
 * Build a CoinGecko API error carrying endpoint and HTTP status metadata.
 *
 * @param {string} endpoint
 * @param {number} status
 * @param {string} [detail]
 * @returns {Error & { status: number, endpoint: string }}
 */
function createHttpError(endpoint, status, detail) {
  const suffix = detail ? ` (${detail})` : '';
  const err = /** @type {Error & { status: number, endpoint: string }} */ (
    new Error(`CoinGecko request failed for ${endpoint}: HTTP ${status}${suffix}`)
  );
  err.status = status;
  err.endpoint = endpoint;
  return err;
}

/**
 * Create a rate-limited, caching CoinGecko API v3 client using Node built-in fetch.
 *
 * @param {{
 *   apiKey?: string | null,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   nowImpl?: () => number,
 *   timeoutMs?: number,
 *   retryBaseMs?: number,
 *   keylessMinIntervalMs?: number,
 *   proMinIntervalMs?: number,
 * }} [options]
 */
export function createCoinGeckoClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const keylessMinIntervalMs = options.keylessMinIntervalMs ?? KEYLESS_MIN_INTERVAL_MS;
  const proMinIntervalMs = options.proMinIntervalMs ?? PRO_MIN_INTERVAL_MS;

  const hasExplicitKey = Object.prototype.hasOwnProperty.call(options, 'apiKey');
  const cache = new Map();
  let lastRequestAt = -Infinity;
  let throttleChain = Promise.resolve();

  /**
   * Resolve runtime connection mode and headers for the current key configuration.
   */
  function getConnectionInfo() {
    const apiKey = hasExplicitKey ? resolveApiKey(options.apiKey) : resolveApiKey();
    const isPro = Boolean(apiKey);
    return {
      apiKey,
      isPro,
      mode: isPro ? 'pro' : 'keyless',
      baseUrl: isPro ? PRO_BASE_URL : KEYLESS_BASE_URL,
      minIntervalMs: isPro ? proMinIntervalMs : keylessMinIntervalMs,
    };
  }

  /**
   * Read a fresh entry from the bounded in-memory cache.
   *
   * @param {string} key
   * @returns {any | null}
   */
  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) {
      return null;
    }
    if (nowImpl() >= entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  /**
   * Store a response in the bounded in-memory cache.
   *
   * @param {string} key
   * @param {any} value
   * @param {number} ttlMs
   */
  function setCached(key, value, ttlMs) {
    if (ttlMs <= 0) {
      return;
    }
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, {
      value,
      expiresAt: nowImpl() + ttlMs,
    });
  }

  /**
   * Reserve the next rate-limited request slot across concurrent callers.
   *
   * @param {number} minIntervalMs
   * @returns {Promise<void>}
   */
  function acquireThrottleSlot(minIntervalMs) {
    const run = async () => {
      const elapsed = nowImpl() - lastRequestAt;
      const waitMs = minIntervalMs - elapsed;
      if (waitMs > 0) {
        await sleepImpl(waitMs);
      }
      lastRequestAt = nowImpl();
    };
    const next = throttleChain.then(run, run);
    throttleChain = next.catch(() => {});
    return next;
  }

  /**
   * Perform a single HTTP GET with AbortController timeout.
   *
   * @param {string} url
   * @param {string} endpoint
   * @param {Record<string, string>} headers
   * @returns {Promise<Response>}
   */
  async function fetchWithTimeout(url, endpoint, headers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const timeoutErr = new Error(
          `CoinGecko request failed for ${endpoint}: timed out after ${timeoutMs}ms`
        );
        timeoutErr.endpoint = endpoint;
        throw timeoutErr;
      }
      const message = err && err.message ? err.message : String(err);
      const networkErr = new Error(`CoinGecko request failed for ${endpoint}: ${message}`);
      networkErr.endpoint = endpoint;
      networkErr.cause = err;
      throw networkErr;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute a cached, throttled, rate-limit-retried CoinGecko GET request.
   *
   * @param {string} endpoint
   * @param {{ ttlMs: number, analystOnly?: boolean }} config
   * @returns {Promise<{ data: any, source: { endpoint: string, fetchedAt: string } } | { available: false, reason: string }>}
   */
  async function requestJson(endpoint, { ttlMs, analystOnly = false }) {
    const conn = getConnectionInfo();
    const cacheKey = `${conn.mode}:${endpoint}`;
    const cached = getCached(cacheKey);
    if (cached !== null) {
      return cached;
    }

    const url = `${conn.baseUrl}${endpoint}`;
    const headers = {
      Accept: 'application/json',
    };
    if (conn.apiKey) {
      headers['x-cg-pro-api-key'] = conn.apiKey;
    }

    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      await acquireThrottleSlot(conn.minIntervalMs);
      const res = await fetchWithTimeout(url, endpoint, headers);

      if (res.status === 429) {
        if (attempt < MAX_RATE_LIMIT_RETRIES) {
          const expBackoffMs = retryBaseMs * 2 ** attempt;
          const retryAfterMs = parseRetryAfterMs(res.headers);
          await sleepImpl(Math.max(expBackoffMs, retryAfterMs));
          continue;
        }
        throw createHttpError(endpoint, 429, 'rate limit exceeded after retries');
      }

      if ((res.status === 401 || res.status === 403) && analystOnly) {
        return {
          available: false,
          reason: `Endpoint ${endpoint} requires a CoinGecko Analyst/Pro API key (HTTP ${res.status})`,
        };
      }

      if (!res.ok) {
        let detail = '';
        try {
          const text = await res.text();
          if (text) {
            detail = text.slice(0, 200);
          }
        } catch {
          // Ignore unreadable body on error responses
        }
        throw createHttpError(endpoint, res.status, detail);
      }

      const data = await res.json();
      const result = {
        data,
        source: {
          endpoint,
          fetchedAt: new Date(nowImpl()).toISOString(),
        },
      };
      setCached(cacheKey, result, ttlMs);
      return result;
    }

    throw createHttpError(endpoint, 429, 'rate limit exceeded');
  }

  /**
   * Report the current client mode (pro/keyless) and available endpoint groups.
   */
  function capabilities() {
    const conn = getConnectionInfo();
    return {
      mode: conn.mode,
      baseUrl: conn.baseUrl,
      hasApiKey: conn.isPro,
      minIntervalMs: conn.minIntervalMs,
      endpointGroups: {
        marketData: true,
        onchainTokenPrice: conn.isPro,
        topGainersLosers: conn.isPro,
        onchainWallets: conn.isPro,
        newsAndInsights: conn.isPro,
      },
    };
  }

  /**
   * Fetch Solana token balances for a wallet (Analyst-only endpoint).
   *
   * @param {string} address
   */
  async function getWalletBalances(address) {
    if (typeof address !== 'string' || address.trim() === '') {
      throw new Error('Wallet address must be a non-empty string');
    }
    const encoded = encodeURIComponent(address.trim());
    const endpoint = `/onchain/wallets/${encoded}/balances?networks=solana&per_page=100&value_usd_min=1`;
    return requestJson(endpoint, { ttlMs: BALANCE_CACHE_TTL_MS, analystOnly: true });
  }

  /**
   * Fetch realized/unrealized Solana PnL for a wallet (Analyst-only endpoint).
   *
   * @param {string} address
   */
  async function getWalletPnl(address) {
    if (typeof address !== 'string' || address.trim() === '') {
      throw new Error('Wallet address must be a non-empty string');
    }
    const encoded = encodeURIComponent(address.trim());
    const endpoint = `/onchain/wallets/${encoded}/pnl?networks=solana`;
    return requestJson(endpoint, { ttlMs: BALANCE_CACHE_TTL_MS, analystOnly: true });
  }

  /**
   * Fetch latest crypto news, optionally filtered by coinId (Analyst-only endpoint).
   *
   * @param {{ coinId?: string, perPage?: number }} [params]
   */
  async function getNews({ coinId, perPage = 20 } = {}) {
    const query = new URLSearchParams({ per_page: String(perPage) });
    if (coinId) {
      query.set('coin_id', String(coinId).trim());
    }
    const endpoint = `/news?${query.toString()}`;
    return requestJson(endpoint, { ttlMs: BALANCE_CACHE_TTL_MS, analystOnly: true });
  }

  /**
   * Fetch structured CoinGecko market insights (Analyst-only endpoint).
   *
   * @param {{ perPage?: number }} [params]
   */
  async function getInsights({ perPage = 20 } = {}) {
    const query = new URLSearchParams({ per_page: String(perPage) });
    const endpoint = `/insights?${query.toString()}`;
    return requestJson(endpoint, { ttlMs: BALANCE_CACHE_TTL_MS, analystOnly: true });
  }

  /**
   * Fetch historical USD market chart data for a coin within a Unix timestamp range.
   *
   * @param {string} coinId
   * @param {number} fromUnix
   * @param {number} toUnix
   */
  async function getMarketChartRange(coinId, fromUnix, toUnix) {
    if (typeof coinId !== 'string' || coinId.trim() === '') {
      throw new Error('coinId must be a non-empty string');
    }
    const fromNum = Number(fromUnix);
    const toNum = Number(toUnix);
    if (!Number.isFinite(fromNum) || !Number.isFinite(toNum)) {
      throw new Error('fromUnix and toUnix must be finite numbers');
    }
    const query = new URLSearchParams({
      vs_currency: 'usd',
      from: String(Math.floor(fromNum)),
      to: String(Math.floor(toNum)),
    });
    const endpoint = `/coins/${encodeURIComponent(coinId.trim())}/market_chart/range?${query.toString()}`;
    return requestJson(endpoint, { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: false });
  }

  /**
   * Fetch USD prices, 24h change, and market cap for one or more CoinGecko coin IDs.
   *
   * @param {string | string[]} ids
   */
  async function getSimplePrice(ids) {
    const idList = normalizeListInput(ids, 'ids');
    const encodedIds = idList.map((id) => encodeURIComponent(id)).join(',');
    const endpoint = `/simple/price?ids=${encodedIds}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true`;
    return requestJson(endpoint, { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: false });
  }

  /**
   * Fetch global cryptocurrency market statistics.
   */
  async function getGlobal() {
    return requestJson('/global', { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: false });
  }

  /**
   * Fetch top 24h gainers and losers across top 1000 coins (Pro/Analyst endpoint).
   */
  async function getTopGainersLosers() {
    const endpoint = '/coins/top_gainers_losers?vs_currency=usd&duration=24h&top_coins=1000';
    return requestJson(endpoint, { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: true });
  }

  /**
   * Fetch trending searches on CoinGecko.
   */
  async function getTrending() {
    return requestJson('/search/trending', { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: false });
  }

  /**
   * Fetch on-chain Solana token prices by mint address.
   *
   * @param {string | string[]} addresses
   */
  async function getOnchainTokenPrice(addresses) {
    const addressList = normalizeListInput(addresses, 'addresses');
    const encoded = addressList.map((addr) => encodeURIComponent(addr)).join(',');
    const endpoint = `/onchain/simple/networks/solana/token_price/${encoded}`;
    return requestJson(endpoint, { ttlMs: PRICE_CACHE_TTL_MS, analystOnly: true });
  }

  return {
    capabilities,
    getWalletBalances,
    getWalletPnl,
    getNews,
    getInsights,
    getMarketChartRange,
    getSimplePrice,
    getGlobal,
    getTopGainersLosers,
    getTrending,
    getOnchainTokenPrice,
    clearCache: () => cache.clear(),
  };
}

const defaultClient = createCoinGeckoClient();

export const capabilities = defaultClient.capabilities;
export const getWalletBalances = defaultClient.getWalletBalances;
export const getWalletPnl = defaultClient.getWalletPnl;
export const getNews = defaultClient.getNews;
export const getInsights = defaultClient.getInsights;
export const getMarketChartRange = defaultClient.getMarketChartRange;
export const getSimplePrice = defaultClient.getSimplePrice;
export const getGlobal = defaultClient.getGlobal;
export const getTopGainersLosers = defaultClient.getTopGainersLosers;
export const getTrending = defaultClient.getTrending;
export const getOnchainTokenPrice = defaultClient.getOnchainTokenPrice;
