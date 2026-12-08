export const SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const LAMPORTS_PER_SOL = 1_000_000_000;
export const REQUEST_TIMEOUT_MS = 15_000;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map([...BASE58_ALPHABET].map((char, index) => [char, index]));

/**
 * Decode a base58-encoded string into raw bytes, returning null on invalid characters.
 *
 * @param {string} input
 * @returns {Uint8Array | null}
 */
function decodeBase58(input) {
  if (typeof input !== 'string' || input.length === 0) {
    return null;
  }

  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === '1') {
    leadingOnes += 1;
  }

  const bytes = [];
  for (let i = leadingOnes; i < input.length; i += 1) {
    const value = BASE58_MAP.get(input[i]);
    if (value === undefined) {
      return null;
    }

    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  const out = new Uint8Array(leadingOnes + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[leadingOnes + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

/**
 * Validate a Solana public key address by base58 decoding and checking for 32 bytes.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function validateAddress(address) {
  if (typeof address !== 'string') {
    return false;
  }
  const decoded = decodeBase58(address);
  return decoded !== null && decoded.length === 32;
}

/**
 * Assert that an address is a valid 32-byte base58 Solana address.
 *
 * @param {string} address
 * @returns {string}
 */
function assertValidAddress(address) {
  if (!validateAddress(address)) {
    throw new Error(`Invalid Solana address: "${String(address)}"`);
  }
  return address;
}

/**
 * Create a Solana JSON-RPC client using Node built-in fetch.
 *
 * @param {{
 *   rpcUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   nowImpl?: () => number,
 * }} [options]
 */
export function createSolanaClient(options = {}) {
  const rpcUrl = options.rpcUrl ?? SOLANA_RPC_URL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  let nextRpcId = 1;

  /**
   * Perform a single JSON-RPC POST request with AbortController timeout.
   *
   * @param {string} method
   * @param {unknown[]} params
   * @returns {Promise<Response>}
   */
  async function postWithTimeout(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const id = nextRpcId;
    nextRpcId += 1;

    try {
      return await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute a Solana JSON-RPC call with 15s timeout and one retry on network error.
   *
   * @param {string} method
   * @param {unknown[]} params
   * @returns {Promise<any>}
   */
  async function rpcCall(method, params) {
    let res;
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      try {
        res = await postWithTimeout(method, params);
        break;
      } catch (err) {
        if (attempt === 0) {
          continue;
        }
        const reason =
          err && err.name === 'AbortError'
            ? `timed out after ${timeoutMs}ms`
            : err && err.message
              ? err.message
              : String(err);
        const wrapped = new Error(`Solana RPC ${method} network error: ${reason}`);
        wrapped.method = method;
        wrapped.cause = err;
        throw wrapped;
      }
    }

    if (!res.ok) {
      const err = new Error(`Solana RPC ${method} failed: HTTP ${res.status}`);
      err.status = res.status;
      err.method = method;
      throw err;
    }

    const payload = await res.json();
    if (payload && payload.error) {
      const code = payload.error.code ?? 'unknown';
      const message = payload.error.message ?? 'Unknown RPC error';
      const err = new Error(`Solana RPC ${method} error (${code}): ${message}`);
      err.code = code;
      err.method = method;
      throw err;
    }

    return payload?.result;
  }

  /**
   * Fetch native SOL balance for a Solana address.
   *
   * @param {string} address
   * @returns {Promise<{
   *   sol: number,
   *   lamports: number,
   *   source: { endpoint: string, method: string, slot: number | null, fetchedAt: string }
   * }>}
   */
  async function getSolBalance(address) {
    assertValidAddress(address);
    const result = await rpcCall('getBalance', [address]);
    const lamports = Number(result?.value ?? 0);
    const sol = lamports / LAMPORTS_PER_SOL;
    return {
      sol,
      lamports,
      source: {
        endpoint: rpcUrl,
        method: 'getBalance',
        slot: result?.context?.slot ?? null,
        fetchedAt: new Date(nowImpl()).toISOString(),
      },
    };
  }

  /**
   * Fetch SPL Token and Token-2022 accounts owned by a Solana address.
   *
   * @param {string} address
   * @returns {Promise<Array<{
   *   mint: string,
   *   amount: string,
   *   decimals: number,
   *   uiAmount: number | null
   * }>>}
   */
  async function getTokenAccounts(address) {
    assertValidAddress(address);

    const [splResult, token2022Result] = await Promise.all([
      rpcCall('getTokenAccountsByOwner', [
        address,
        { programId: SPL_TOKEN_PROGRAM_ID },
        { encoding: 'jsonParsed' },
      ]),
      rpcCall('getTokenAccountsByOwner', [
        address,
        { programId: TOKEN_2022_PROGRAM_ID },
        { encoding: 'jsonParsed' },
      ]),
    ]);

    const accounts = [
      ...(Array.isArray(splResult?.value) ? splResult.value : []),
      ...(Array.isArray(token2022Result?.value) ? token2022Result.value : []),
    ];

    const parsed = [];
    for (const item of accounts) {
      const info = item?.account?.data?.parsed?.info;
      const tokenAmount = info?.tokenAmount;
      if (!info?.mint || !tokenAmount) {
        continue;
      }
      const uiAmount =
        typeof tokenAmount.uiAmount === 'number'
          ? tokenAmount.uiAmount
          : tokenAmount.uiAmountString != null
            ? Number(tokenAmount.uiAmountString)
            : null;
      parsed.push({
        mint: info.mint,
        amount: String(tokenAmount.amount ?? '0'),
        decimals: Number(tokenAmount.decimals ?? 0),
        uiAmount,
      });
    }

    return parsed;
  }

  /**
   * Fetch recent transaction signatures for a Solana address.
   *
   * @param {string} address
   * @param {number} [limit=10]
   * @returns {Promise<Array<{
   *   signature: string,
   *   slot: number,
   *   blockTime: number | null,
   *   err: unknown
   * }>>}
   */
  async function getRecentActivity(address, limit = 10) {
    assertValidAddress(address);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('limit must be an integer between 1 and 1000');
    }

    const result = await rpcCall('getSignaturesForAddress', [address, { limit }]);
    if (!Array.isArray(result)) {
      return [];
    }

    return result.map((entry) => ({
      signature: entry.signature,
      slot: entry.slot,
      blockTime: entry.blockTime ?? null,
      err: entry.err ?? null,
    }));
  }

  return {
    validateAddress,
    getSolBalance,
    getTokenAccounts,
    getRecentActivity,
  };
}

const defaultClient = createSolanaClient();

export const getSolBalance = defaultClient.getSolBalance;
export const getTokenAccounts = defaultClient.getTokenAccounts;
export const getRecentActivity = defaultClient.getRecentActivity;
