const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const PORTFOLIO_SWING_PCT_THRESHOLD = 10;

/**
 * Coerce a value to a finite number, returning null otherwise.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Extract normalized holding fields across CoinGecko/Solana/fixture shapes.
 *
 * @param {Record<string, any>} raw
 */
function normalizeHolding(raw) {
  const symbol = typeof raw?.symbol === 'string' && raw.symbol.trim() !== ''
    ? raw.symbol.trim()
    : null;
  const coinId = typeof (raw?.coinId ?? raw?.coin_id) === 'string' && (raw.coinId ?? raw.coin_id).trim() !== ''
    ? String(raw.coinId ?? raw.coin_id).trim()
    : null;
  const mint = typeof raw?.mint === 'string' && raw.mint.trim() !== ''
    ? raw.mint.trim()
    : null;
  const amount = toFiniteNumber(raw?.amount ?? raw?.uiAmount ?? raw?.balance) ?? 0;
  const priceUsd = toFiniteNumber(raw?.priceUsd ?? raw?.price_usd);
  const valueUsd = toFiniteNumber(raw?.valueUsd ?? raw?.value_usd);
  const change24hPct = toFiniteNumber(
    raw?.change24hPct ??
      raw?.change_24h_pct ??
      raw?.priceChange24hPct ??
      raw?.price_change_percentage_24h
  );
  const token = symbol || coinId || mint || 'UNKNOWN';

  return {
    token,
    symbol,
    coinId,
    mint,
    amount,
    priceUsd,
    valueUsd,
    change24hPct,
  };
}

/**
 * Determine whether two normalized holdings represent the same token.
 *
 * @param {ReturnType<typeof normalizeHolding>} a
 * @param {ReturnType<typeof normalizeHolding>} b
 * @returns {boolean}
 */
function isSameHolding(a, b) {
  if (a.mint && b.mint) {
    return a.mint === b.mint;
  }
  if (a.coinId && b.coinId) {
    return a.coinId.toLowerCase() === b.coinId.toLowerCase();
  }
  if (a.symbol && b.symbol) {
    return a.symbol.toUpperCase() === b.symbol.toUpperCase();
  }
  return a.token === b.token;
}

/**
 * Extract total USD value from a snapshot object.
 *
 * @param {Record<string, any> | null | undefined} snapshot
 * @returns {number | null}
 */
function extractSnapshotTotalUsd(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return null;
  }
  const direct = toFiniteNumber(
    snapshot.totalValueUsd ?? snapshot.total_value_usd ?? snapshot.totalUsd
  );
  if (direct !== null) {
    return direct;
  }
  if (!Array.isArray(snapshot.holdings) || snapshot.holdings.length === 0) {
    return null;
  }
  let sum = 0;
  let hasAnyValue = false;
  for (const raw of snapshot.holdings) {
    const val = toFiniteNumber(raw?.valueUsd ?? raw?.value_usd);
    if (val !== null) {
      sum += val;
      hasAnyValue = true;
    }
  }
  return hasAnyValue ? sum : null;
}

/**
 * Extract total PnL USD from normalized or CoinGecko raw PnL payload.
 *
 * @param {Record<string, any> | null | undefined} pnl
 * @returns {number | null}
 */
function extractTotalPnlUsd(pnl) {
  if (!pnl || typeof pnl !== 'object' || pnl.available === false) {
    return null;
  }
  const attrs = pnl.data?.attributes ?? pnl.data ?? pnl;
  const directTotal = toFiniteNumber(
    attrs.totalUsd ?? attrs.total_pnl_usd ?? attrs.totalPnlUsd
  );
  if (directTotal !== null) {
    return directTotal;
  }
  const realized = toFiniteNumber(
    attrs.realizedUsd ?? attrs.realized_pnl_usd ?? attrs.realizedPnlUsd
  );
  const unrealized = toFiniteNumber(
    attrs.unrealizedUsd ?? attrs.unrealized_pnl_usd ?? attrs.unrealizedPnlUsd
  );
  if (realized !== null || unrealized !== null) {
    return (realized ?? 0) + (unrealized ?? 0);
  }
  return null;
}

/**
 * Normalize a news payload into an array of news items.
 *
 * @param {unknown} news
 * @returns {Array<Record<string, any>>}
 */
function extractNewsItems(news) {
  if (!news || (typeof news === 'object' && news.available === false)) {
    return [];
  }
  if (Array.isArray(news)) {
    return news;
  }
  if (typeof news === 'object') {
    if (Array.isArray(news.items)) {
      return news.items;
    }
    if (Array.isArray(news.data)) {
      return news.data;
    }
    if (Array.isArray(news.data?.data)) {
      return news.data.data;
    }
  }
  return [];
}

/**
 * Format signed USD change for alert messages.
 *
 * @param {number} value
 * @returns {string}
 */
function formatSignedUsd(value) {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

/**
 * Format signed percentage for alert messages.
 *
 * @param {number} value
 * @returns {string}
 */
function formatSignedPct(value) {
  const sign = value >= 0 ? '+' : '-';
  return `${sign}${Math.abs(value).toFixed(2)}%`;
}

/**
 * Build the deduplication key for an alert within a wallet scope.
 *
 * @param {string} type
 * @param {string | undefined} token
 * @returns {string}
 */
function dedupKey(type, token) {
  return `${String(type)}::${String(token ?? '')}`;
}

/**
 * Check whether an alert matches a recent alert within the 24-hour dedup window.
 *
 * @param {{ type: string, token?: string }} candidate
 * @param {Array<Record<string, any>>} recentAlerts
 * @param {number} nowMs
 * @param {string | null} wallet
 * @returns {boolean}
 */
function isSuppressedByRecent(candidate, recentAlerts, nowMs, wallet) {
  const targetKey = dedupKey(candidate.type, candidate.token);
  for (const recent of recentAlerts) {
    if (!recent || typeof recent !== 'object') {
      continue;
    }
    if (wallet && recent.wallet && recent.wallet !== wallet) {
      continue;
    }
    if (dedupKey(recent.type, recent.token) !== targetKey) {
      continue;
    }
    const recentMs = Date.parse(recent.at ?? recent.recordedAt ?? '');
    if (!Number.isFinite(recentMs)) {
      continue;
    }
    const ageMs = nowMs - recentMs;
    if (ageMs >= 0 && ageMs < DEDUP_WINDOW_MS) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate deterministic wallet monitoring alerts against snapshot, previous snapshot,
 * PnL, and news inputs, deduplicating repeats within 24 hours.
 *
 * Pure function: performs no network calls or file I/O.
 *
 * @param {{
 *   snapshot?: Record<string, any> | null,
 *   prevSnapshot?: Record<string, any> | null,
 *   pnl?: Record<string, any> | null,
 *   news?: unknown,
 *   recentAlerts?: Array<Record<string, any>>,
 *   config?: Record<string, any>,
 * }} [params]
 * @returns {Array<{
 *   type: string,
 *   severity: 'info' | 'warning' | 'important',
 *   message: string,
 *   at: string,
 *   token?: string,
 *   data?: Record<string, any>
 * }>}
 */
export function evaluateAlerts({
  snapshot = null,
  prevSnapshot = null,
  pnl = null,
  news = null,
  recentAlerts = [],
  config = {},
} = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    return [];
  }

  const alertMovePct = toFiniteNumber(config?.alertMovePct ?? config?.ALERT_MOVE_PCT) ?? 5;
  const alertPnlUsd = toFiniteNumber(config?.alertPnlUsd ?? config?.ALERT_PNL_USD) ?? 100;

  const atCandidate = config?.now ?? snapshot.capturedAt ?? new Date().toISOString();
  const nowMs = Date.parse(atCandidate);
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const at = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date(effectiveNowMs).toISOString();
  const wallet = typeof snapshot.wallet === 'string' && snapshot.wallet.trim() !== ''
    ? snapshot.wallet.trim()
    : null;

  const currentHoldings = Array.isArray(snapshot.holdings)
    ? snapshot.holdings.map(normalizeHolding)
    : [];
  const prevHoldings = Array.isArray(prevSnapshot?.holdings)
    ? prevSnapshot.holdings.map(normalizeHolding)
    : null;

  const candidates = [];

  // 1. Holding 24h move >= ALERT_MOVE_PCT (warning)
  for (const holding of currentHoldings) {
    if (holding.change24hPct === null || Math.abs(holding.change24hPct) < alertMovePct) {
      continue;
    }
    candidates.push({
      type: 'holding_move',
      severity: 'warning',
      token: holding.token,
      message: `${holding.token} moved ${formatSignedPct(holding.change24hPct)} in 24h (threshold: ${alertMovePct}%)`,
      at,
      data: {
        symbol: holding.symbol,
        coinId: holding.coinId,
        mint: holding.mint,
        change24hPct: holding.change24hPct,
        priceUsd: holding.priceUsd,
        thresholdPct: alertMovePct,
      },
    });
  }

  // 2 & 3. Token added / token left wallet vs previous snapshot
  if (prevHoldings !== null) {
    for (const holding of currentHoldings) {
      if (holding.amount <= 0) {
        continue;
      }
      const prevMatch = prevHoldings.find((prev) => isSameHolding(holding, prev) && prev.amount > 0);
      if (!prevMatch) {
        const valueSuffix = holding.valueUsd !== null ? `, $${holding.valueUsd.toFixed(2)}` : '';
        candidates.push({
          type: 'token_added',
          severity: 'info',
          token: holding.token,
          message: `New token ${holding.token} appeared in wallet (${holding.amount} ${holding.token}${valueSuffix})`,
          at,
          data: {
            symbol: holding.symbol,
            coinId: holding.coinId,
            mint: holding.mint,
            amount: holding.amount,
            valueUsd: holding.valueUsd,
          },
        });
      }
    }

    for (const prevHolding of prevHoldings) {
      if (prevHolding.amount <= 0) {
        continue;
      }
      const currMatch = currentHoldings.find(
        (curr) => isSameHolding(curr, prevHolding) && curr.amount > 0
      );
      if (!currMatch) {
        candidates.push({
          type: 'token_removed',
          severity: 'warning',
          token: prevHolding.token,
          message: `Token ${prevHolding.token} left the wallet (previous amount: ${prevHolding.amount} ${prevHolding.token})`,
          at,
          data: {
            symbol: prevHolding.symbol,
            coinId: prevHolding.coinId,
            mint: prevHolding.mint,
            previousAmount: prevHolding.amount,
            previousValueUsd: prevHolding.valueUsd,
          },
        });
      }
    }
  }

  // 4. Total portfolio value swing >= ALERT_PNL_USD or >= 10% (important)
  if (prevSnapshot && typeof prevSnapshot === 'object') {
    const currTotal = extractSnapshotTotalUsd(snapshot);
    const prevTotal = extractSnapshotTotalUsd(prevSnapshot);
    if (currTotal !== null && prevTotal !== null) {
      const diffUsd = currTotal - prevTotal;
      const diffPct = prevTotal > 0 ? (diffUsd / prevTotal) * 100 : null;
      const hitUsd = Math.abs(diffUsd) >= alertPnlUsd;
      const hitPct = diffPct !== null && Math.abs(diffPct) >= PORTFOLIO_SWING_PCT_THRESHOLD;
      if (hitUsd || hitPct) {
        const pctSuffix = diffPct !== null ? ` (${formatSignedPct(diffPct)})` : '';
        candidates.push({
          type: 'portfolio_swing',
          severity: 'important',
          message: `Portfolio value swung ${formatSignedUsd(diffUsd)}${pctSuffix} from $${prevTotal.toFixed(2)} to $${currTotal.toFixed(2)}`,
          at,
          data: {
            currentTotalUsd: currTotal,
            previousTotalUsd: prevTotal,
            diffUsd,
            diffPct,
            thresholdUsd: alertPnlUsd,
            thresholdPct: PORTFOLIO_SWING_PCT_THRESHOLD,
          },
        });
      }
    }
  }

  // 5. PnL swing >= ALERT_PNL_USD (warning)
  if (pnl && typeof pnl === 'object' && pnl.available !== false) {
    const currPnlUsd = extractTotalPnlUsd(pnl);
    const prevPnlSource = prevSnapshot?.pnl ?? pnl.previous ?? (
      pnl.prevTotalUsd !== undefined ? { totalUsd: pnl.prevTotalUsd } : null
    );
    const prevPnlUsd = extractTotalPnlUsd(prevPnlSource);
    const explicitSwing = toFiniteNumber(pnl.swingUsd ?? pnl.changeUsd ?? pnl.pnlSwingUsd);
    const deltaUsd =
      currPnlUsd !== null && prevPnlUsd !== null
        ? currPnlUsd - prevPnlUsd
        : explicitSwing;

    if (deltaUsd !== null && Math.abs(deltaUsd) >= alertPnlUsd) {
      candidates.push({
        type: 'pnl_swing',
        severity: 'warning',
        message: `Wallet PnL swung ${formatSignedUsd(deltaUsd)} (threshold: $${alertPnlUsd.toFixed(2)})`,
        at,
        data: {
          currentPnlUsd: currPnlUsd,
          previousPnlUsd: prevPnlUsd,
          deltaUsd,
          thresholdUsd: alertPnlUsd,
        },
      });
    }
  }

  // 6. News item whose related_coin_ids intersect current holdings (info, include headline)
  const newsItems = extractNewsItems(news);
  if (newsItems.length > 0) {
    const holdingsByCoinId = new Map();
    for (const holding of currentHoldings) {
      if (holding.coinId && holding.amount > 0) {
        holdingsByCoinId.set(holding.coinId.toLowerCase(), holding);
      }
    }

    for (const item of newsItems) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const relatedRaw = item.related_coin_ids ?? item.relatedCoinIds ?? item.coin_ids ?? [];
      if (!Array.isArray(relatedRaw) || relatedRaw.length === 0) {
        continue;
      }
      const matchedCoinIds = relatedRaw
        .map((id) => String(id ?? '').trim().toLowerCase())
        .filter((id) => holdingsByCoinId.has(id));

      if (matchedCoinIds.length === 0) {
        continue;
      }

      const headline = String(item.title ?? item.headline ?? 'Untitled news').trim();
      for (const coinId of matchedCoinIds) {
        const matchedHolding = holdingsByCoinId.get(coinId);
        candidates.push({
          type: 'news_match',
          severity: 'info',
          token: matchedHolding.token,
          message: `News for ${matchedHolding.token}: "${headline}"`,
          at,
          data: {
            headline,
            outlet: item.news_site ?? item.outlet ?? item.source ?? null,
            publishedAt: item.updated_at ?? item.published_at ?? item.publishedAt ?? item.created_at ?? null,
            url: item.url ?? null,
            relatedCoinIds: relatedRaw,
            matchedCoinId: matchedHolding.coinId,
          },
        });
      }
    }
  }

  // Deduplicate against recentAlerts (last 24h) and within current batch by (type + token)
  const recentList = Array.isArray(recentAlerts) ? recentAlerts : [];
  const emittedKeys = new Set();
  const result = [];

  for (const candidate of candidates) {
    const key = dedupKey(candidate.type, candidate.token);
    if (emittedKeys.has(key)) {
      continue;
    }
    if (isSuppressedByRecent(candidate, recentList, effectiveNowMs, wallet)) {
      continue;
    }
    emittedKeys.add(key);
    result.push(candidate);
  }

  return result;
}
