import fs from 'node:fs';
import path from 'node:path';

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULTS = Object.freeze({
  ALERT_MOVE_PCT: 5,
  ALERT_PNL_USD: 100,
  DATA_DIR: './data',
  PORT: 3000,
});

/**
 * Parse the contents of a .env file into a key-value map.
 * Supports comments, blank lines, optional `export ` prefix, and quoted values.
 *
 * @param {string} raw
 * @returns {Record<string, string>}
 */
function parseEnvContent(raw) {
  const parsed = {};
  const lines = raw.split(/\r?\n/);

  for (const rawLine of lines) {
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
    if (!ENV_KEY_RE.test(key)) {
      continue;
    }

    let value = line.slice(eqIndex + 1).trim();
    const isDoubleQuoted = value.startsWith('"') && value.endsWith('"') && value.length >= 2;
    const isSingleQuoted = value.startsWith("'") && value.endsWith("'") && value.length >= 2;

    if (isDoubleQuoted || isSingleQuoted) {
      value = value.slice(1, -1);
      if (isDoubleQuoted) {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t');
      }
    } else {
      const inlineComment = value.indexOf(' #');
      if (inlineComment !== -1) {
        value = value.slice(0, inlineComment).trimEnd();
      }
    }

    parsed[key] = value;
  }

  return parsed;
}

/**
 * Load an optional .env file from disk without mutating process.env.
 *
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
function readOptionalEnvFile(envPath) {
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    return parseEnvContent(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {};
    }
    throw new Error(`Failed to read ${envPath}: ${err.message}`);
  }
}

/**
 * Parse a non-negative finite number from a raw string or fallback default.
 *
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {string} name
 * @param {string[]} errors
 * @returns {number}
 */
function parseNonNegativeNumber(raw, fallback, name, errors) {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0) {
    errors.push(`${name} must be a non-negative number (received "${raw}")`);
    return fallback;
  }
  return value;
}

/**
 * Parse a valid TCP port (1-65535) from a raw string or fallback default.
 *
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {string[]} errors
 * @returns {number}
 */
function parsePort(raw, fallback, errors) {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    errors.push(`PORT must be an integer between 1 and 65535 (received "${raw}")`);
    return fallback;
  }
  return value;
}

/**
 * Build and validate the runtime configuration from process.env and optional .env.
 *
 * @returns {Readonly<{
 *   coingeckoApiKey: string | null,
 *   watchWallets: readonly string[],
 *   alertMovePct: number,
 *   alertPnlUsd: number,
 *   dataDir: string,
 *   port: number,
 *   demoMode: boolean
 * }>}
 */
function buildConfig() {
  const cwd = process.cwd();
  const fileEnv = readOptionalEnvFile(path.resolve(cwd, '.env'));

  const getEnv = (key) => {
    if (process.env[key] !== undefined) {
      return process.env[key];
    }
    return fileEnv[key];
  };

  const demoMode = process.argv.includes('--demo');
  const missing = [];
  const errors = [];

  const rawApiKey = getEnv('COINGECKO_API_KEY');
  const coingeckoApiKey = rawApiKey && rawApiKey.trim() !== '' ? rawApiKey.trim() : null;

  const rawWallets = getEnv('WATCH_WALLETS');
  const parsedWallets = rawWallets
    ? rawWallets
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];

  if (!demoMode && parsedWallets.length === 0) {
    missing.push('WATCH_WALLETS');
  }

  const watchWallets = [...new Set(parsedWallets)];
  for (const address of watchWallets) {
    if (!SOLANA_ADDRESS_RE.test(address)) {
      errors.push(
        `WATCH_WALLETS contains invalid Solana address "${address}" (expected base58, 32-44 chars)`
      );
    }
  }

  const alertMovePct = parseNonNegativeNumber(
    getEnv('ALERT_MOVE_PCT'),
    DEFAULTS.ALERT_MOVE_PCT,
    'ALERT_MOVE_PCT',
    errors
  );

  const alertPnlUsd = parseNonNegativeNumber(
    getEnv('ALERT_PNL_USD'),
    DEFAULTS.ALERT_PNL_USD,
    'ALERT_PNL_USD',
    errors
  );

  const rawDataDir = getEnv('DATA_DIR');
  const dataDirInput = rawDataDir && rawDataDir.trim() !== '' ? rawDataDir.trim() : DEFAULTS.DATA_DIR;
  const dataDir = path.resolve(cwd, dataDirInput);

  const port = parsePort(getEnv('PORT'), DEFAULTS.PORT, errors);

  if (missing.length > 0 || errors.length > 0) {
    const parts = [];
    if (missing.length > 0) {
      parts.push(`Missing required environment variables: ${missing.join(', ')}`);
    }
    if (errors.length > 0) {
      parts.push(`Configuration errors:\n- ${errors.join('\n- ')}`);
    }
    throw new Error(parts.join('\n'));
  }

  return Object.freeze({
    coingeckoApiKey,
    watchWallets: Object.freeze(watchWallets),
    alertMovePct,
    alertPnlUsd,
    dataDir,
    port,
    demoMode,
  });
}

const config = buildConfig();

export default config;
