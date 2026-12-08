const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const AMOUNT_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 6,
});

const WIB_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const WIB_TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jakarta',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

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
 * Format a USD amount with 2 decimals, or 'unavailable' when missing.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatUsd(value) {
  const num = toFiniteNumber(value);
  if (num === null) {
    return 'unavailable';
  }
  const absFormatted = USD_FORMATTER.format(Math.abs(num));
  return num < 0 ? `-$${absFormatted}` : `$${absFormatted}`;
}

/**
 * Format a signed USD delta with 2 decimals.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatSignedUsd(value) {
  const num = toFiniteNumber(value);
  if (num === null) {
    return 'unavailable';
  }
  const absFormatted = USD_FORMATTER.format(Math.abs(num));
  return `${num >= 0 ? '+' : '-'}$${absFormatted}`;
}

/**
 * Format a percentage with 2 decimals.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatPct(value) {
  const num = toFiniteNumber(value);
  if (num === null) {
    return 'unavailable';
  }
  return `${num.toFixed(2)}%`;
}

/**
 * Format a signed percentage with 2 decimals.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatSignedPct(value) {
  const num = toFiniteNumber(value);
  if (num === null) {
    return 'unavailable';
  }
  return `${num >= 0 ? '+' : '-'}${Math.abs(num).toFixed(2)}%`;
}

/**
 * Format a token quantity cleanly.
 *
 * @param {number | null | undefined} value
 * @returns {string}
 */
function formatAmount(value) {
  const num = toFiniteNumber(value);
  if (num === null) {
    return 'unavailable';
  }
  return AMOUNT_FORMATTER.format(num);
}

/**
 * Shorten a Solana wallet address for headings and summary lines.
 *
 * @param {string | null | undefined} wallet
 * @returns {string}
 */
export function shortWallet(wallet) {
  if (typeof wallet !== 'string' || wallet.trim() === '') {
    return 'unknown';
  }
  const trimmed = wallet.trim();
  if (trimmed.length <= 12) {
    return trimmed;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Format a date/timestamp into WIB (Asia/Jakarta, UTC+7) date and time strings.
 *
 * @param {string | number | Date | undefined} input
 * @returns {{ iso: string, dateWib: string, timeWib: string }}
 */
export function formatWibTimestamp(input) {
  const date = input instanceof Date ? input : new Date(input ?? Date.now());
  const validDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return {
    iso: validDate.toISOString(),
    dateWib: WIB_DATE_FORMATTER.format(validDate),
    timeWib: WIB_TIME_FORMATTER.format(validDate),
  };
}

/**
 * Escape Markdown table cell separators.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Format a Unix timestamp (seconds or ms) or ISO string into ISO UTC.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function formatPublishedAt(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return 'unavailable';
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return String(raw);
}

/**
 * Extract the inner price map from either a raw CoinGecko simple/price response or { data, source }.
 *
 * @param {Record<string, any> | null | undefined} prices
 * @returns {{ map: Record<string, any>, endpoint: string | null }}
 */
function unwrapPrices(prices) {
  if (!prices || typeof prices !== 'object' || prices.available === false) {
    return { map: {}, endpoint: null };
  }
  if (prices.data && typeof prices.data === 'object' && prices.source) {
    return {
      map: prices.data,
      endpoint: prices.source.endpoint ?? '/simple/price',
    };
  }
  return {
    map: prices,
    endpoint: prices.source?.endpoint ?? null,
  };
}

/**
 * Normalize holdings from snapshot and optionally enrich from CoinGecko simple/price map.
 *
 * @param {Record<string, any> | null | undefined} snapshot
 * @param {{ map: Record<string, any>, endpoint: string | null }} priceInfo
 */
function resolveHoldings(snapshot, priceInfo) {
  const rawList = Array.isArray(snapshot?.holdings) ? snapshot.holdings : [];
  return rawList.map((raw) => {
    const symbol = String(raw?.symbol ?? raw?.coinId ?? raw?.coin_id ?? raw?.mint ?? 'UNKNOWN').trim();
    const coinId = raw?.coinId ?? raw?.coin_id ?? null;
    const amount = toFiniteNumber(raw?.amount ?? raw?.uiAmount ?? raw?.balance);
    const priceEntry = coinId ? priceInfo.map[coinId] : null;

    const priceUsd =
      toFiniteNumber(raw?.priceUsd ?? raw?.price_usd) ??
      toFiniteNumber(priceEntry?.usd);
    const change24hPct =
      toFiniteNumber(
        raw?.change24hPct ??
          raw?.change_24h_pct ??
          raw?.priceChange24hPct ??
          raw?.price_change_percentage_24h
      ) ?? toFiniteNumber(priceEntry?.usd_24h_change);

    const valueUsd =
      toFiniteNumber(raw?.valueUsd ?? raw?.value_usd) ??
      (amount !== null && priceUsd !== null ? amount * priceUsd : null);

    const balanceSource = raw?.source ?? snapshot?.balanceSource ?? null;
    const priceSource = raw?.priceSource ?? (priceEntry ? priceInfo.endpoint ?? '/simple/price' : null);
    // Display only the endpoint path (no query string) to keep the table readable.
    const shortSource = (label) => (label ? String(label).split('?')[0] : null);
    let sourceLabel = 'unavailable';
    const balanceShort = shortSource(balanceSource);
    const priceShort = shortSource(priceSource);
    if (balanceShort && priceShort && balanceShort !== priceShort) {
      sourceLabel = `${balanceShort} + ${priceShort}`;
    } else if (priceShort || balanceShort) {
      sourceLabel = priceShort || balanceShort;
    }

    return {
      symbol,
      name: raw?.name ?? null,
      mint: raw?.mint ?? null,
      coinId,
      amount,
      priceUsd,
      change24hPct,
      valueUsd,
      source: sourceLabel,
    };
  });
}

/**
 * Compute total USD value from snapshot or resolved holdings.
 *
 * @param {Record<string, any> | null | undefined} snapshot
 * @param {ReturnType<typeof resolveHoldings>} holdings
 * @returns {number | null}
 */
function resolveTotalValueUsd(snapshot, holdings) {
  const explicit = toFiniteNumber(
    snapshot?.totalValueUsd ?? snapshot?.total_value_usd ?? snapshot?.totalUsd
  );
  if (explicit !== null) {
    return explicit;
  }
  if (holdings.length === 0) {
    return 0;
  }
  let sum = 0;
  let hasAny = false;
  for (const h of holdings) {
    if (h.valueUsd !== null) {
      sum += h.valueUsd;
      hasAny = true;
    }
  }
  return hasAny ? sum : null;
}

/**
 * Unwrap CoinGecko /global response or normalized global stats.
 *
 * @param {Record<string, any> | null | undefined} globalData
 */
function parseGlobalData(globalData) {
  if (!globalData || typeof globalData !== 'object') {
    return { available: false, reason: 'Global market data not fetched' };
  }
  if (globalData.available === false) {
    return { available: false, reason: globalData.reason || 'Global market data unavailable' };
  }
  const inner = globalData.data?.data ?? globalData.data ?? globalData;
  const totalMarketCapUsd = toFiniteNumber(
    inner.totalMarketCapUsd ?? inner.total_market_cap?.usd
  );
  const marketCapChange24hPct = toFiniteNumber(
    inner.marketCapChange24hPct ?? inner.market_cap_change_percentage_24h_usd
  );
  const btcDominancePct = toFiniteNumber(
    inner.btcDominancePct ?? inner.market_cap_percentage?.btc
  );

  if (totalMarketCapUsd === null && marketCapChange24hPct === null && btcDominancePct === null) {
    return { available: false, reason: 'Global market response missing expected fields' };
  }

  return {
    available: true,
    totalMarketCapUsd,
    marketCapChange24hPct,
    btcDominancePct,
    source: globalData.source ?? null,
  };
}

/**
 * Unwrap CoinGecko /coins/top_gainers_losers response or normalized movers.
 *
 * @param {Record<string, any> | null | undefined} movers
 */
function parseMovers(movers) {
  if (!movers || typeof movers !== 'object') {
    return { available: false, reason: 'Top gainers/losers requires CoinGecko Analyst/Pro API key' };
  }
  if (movers.available === false) {
    return { available: false, reason: movers.reason || 'Top gainers/losers unavailable' };
  }
  const inner = movers.data ?? movers;
  const gainers = Array.isArray(inner.top_gainers)
    ? inner.top_gainers
    : Array.isArray(inner.gainers)
      ? inner.gainers
      : [];
  const losers = Array.isArray(inner.top_losers)
    ? inner.top_losers
    : Array.isArray(inner.losers)
      ? inner.losers
      : [];

  return {
    available: true,
    gainers: gainers.slice(0, 3),
    losers: losers.slice(0, 3),
    source: movers.source ?? null,
  };
}

/**
 * Compute percentage price change from a market_chart/range payload when available.
 *
 * @param {Record<string, any> | null | undefined} item
 * @returns {number | null}
 */
function extractPriceChangeSinceHeadline(item) {
  const direct = toFiniteNumber(
    item?.priceChangeSinceHeadlinePct ??
      item?.priceChangeSincePct ??
      item?.changeSinceHeadlinePct
  );
  if (direct !== null) {
    return direct;
  }
  const series = item?.marketChartRange?.prices ?? item?.market_chart_range?.prices;
  if (Array.isArray(series) && series.length >= 2) {
    const start = toFiniteNumber(series[0]?.[1]);
    const end = toFiniteNumber(series[series.length - 1]?.[1]);
    if (start !== null && end !== null && start > 0) {
      return ((end - start) / start) * 100;
    }
  }
  return null;
}

/**
 * Collect normalized data gaps and source entries from explicit sources and component payloads.
 *
 * @param {Array<Record<string, any>> | undefined} sources
 * @param {Record<string, any>} payloads
 */
function collectSourcesAndGaps(sources, payloads) {
  const allSources = [];
  const seenKeys = new Set();

  const pushSource = (entry) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const endpoint = String(entry.endpoint ?? entry.name ?? '').trim();
    if (!endpoint) {
      return;
    }
    const available = entry.available !== false;
    const key = `${endpoint}::${available ? 'ok' : 'gap'}`;
    if (seenKeys.has(key)) {
      return;
    }
    seenKeys.add(key);
    allSources.push({
      endpoint,
      fetchedAt: entry.fetchedAt ?? null,
      available,
      reason: entry.reason ?? null,
    });
  };

  if (Array.isArray(sources)) {
    for (const src of sources) {
      pushSource(src);
    }
  }

  for (const [label, payload] of Object.entries(payloads)) {
    if (!payload || typeof payload !== 'object') {
      continue;
    }
    if (payload.source && typeof payload.source === 'object') {
      pushSource({
        endpoint: payload.source.endpoint,
        fetchedAt: payload.source.fetchedAt,
        available: payload.available !== false,
        reason: payload.reason ?? null,
      });
    } else if (payload.available === false) {
      const hasMatchingGap = allSources.some(
        (s) => !s.available && (s.endpoint.includes(label) || s.reason === payload.reason)
      );
      if (!hasMatchingGap) {
        pushSource({
          endpoint: payload.endpoint ?? label,
          fetchedAt: payload.fetchedAt ?? null,
          available: false,
          reason: payload.reason ?? `${label} unavailable`,
        });
      }
    }
  }

  const gaps = allSources.filter((s) => !s.available);
  return { allSources, gaps };
}

/**
 * Generate a deterministic Markdown brief and summary metadata from wallet monitoring data.
 *
 * Pure function: no LLM calls, no network requests, never invents missing numbers.
 *
 * @param {{
 *   wallet?: string,
 *   snapshot?: Record<string, any> | null,
 *   prevSnapshot?: Record<string, any> | null,
 *   pnl?: Record<string, any> | null,
 *   news?: unknown,
 *   insights?: unknown,
 *   globalData?: Record<string, any> | null,
 *   prices?: Record<string, any> | null,
 *   movers?: Record<string, any> | null,
 *   alerts?: Array<Record<string, any>>,
 *   sources?: Array<Record<string, any>>,
 *   generatedAt?: string | number | Date
 * }} [input]
 * @returns {{
 *   markdown: string,
 *   summary: {
 *     wallet: string,
 *     walletShort: string,
 *     dateWib: string,
 *     generatedAt: string,
 *     totalValueUsd: number | null,
 *     change24hUsd: number | null,
 *     change24hPct: number | null,
 *     holdingsCount: number,
 *     alertsCount: number,
 *     dataGapsCount: number,
 *     text: string
 *   }
 * }}
 */
export function generateBrief({
  wallet,
  snapshot = null,
  prevSnapshot = null,
  pnl = null,
  news = null,
  insights = null,
  globalData = null,
  prices = null,
  movers = null,
  alerts = [],
  sources = [],
  generatedAt,
} = {}) {
  const walletAddr = String(wallet ?? snapshot?.wallet ?? 'unknown').trim() || 'unknown';
  const walletShort = shortWallet(walletAddr);
  const { iso: generatedAtIso, dateWib, timeWib } = formatWibTimestamp(
    generatedAt ?? snapshot?.capturedAt
  );

  const priceInfo = unwrapPrices(prices);
  const holdings = resolveHoldings(snapshot, priceInfo);
  const sortedHoldings = [...holdings].sort((a, b) => {
    if (a.valueUsd === null && b.valueUsd === null) {
      return 0;
    }
    if (a.valueUsd === null) {
      return 1;
    }
    if (b.valueUsd === null) {
      return -1;
    }
    return b.valueUsd - a.valueUsd;
  });

  const totalValueUsd = resolveTotalValueUsd(snapshot, holdings);
  const prevTotalUsd = prevSnapshot
    ? resolveTotalValueUsd(prevSnapshot, resolveHoldings(prevSnapshot, { map: {}, endpoint: null }))
    : null;
  const change24hUsd =
    totalValueUsd !== null && prevTotalUsd !== null ? totalValueUsd - prevTotalUsd : null;
  const change24hPct =
    change24hUsd !== null && prevTotalUsd !== null && prevTotalUsd > 0
      ? (change24hUsd / prevTotalUsd) * 100
      : null;

  const lines = [];

  // 1. Header
  lines.push(`# Wallet Watchdog Brief — ${walletShort}`);
  lines.push('');
  lines.push(`- **Wallet:** \`${walletAddr}\``);
  lines.push(`- **Date (WIB):** ${dateWib} (UTC+7)`);
  lines.push(`- **Generated at:** ${generatedAtIso} (${timeWib} WIB)`);
  lines.push('');

  // 2. Portfolio Summary
  lines.push('## Portfolio Summary');
  lines.push('');
  lines.push(`- **Total Value (USD):** ${formatUsd(totalValueUsd)}`);
  if (change24hUsd !== null) {
    const pctPart = change24hPct !== null ? ` (${formatSignedPct(change24hPct)})` : '';
    const prevTime = prevSnapshot?.capturedAt ? ` since ${prevSnapshot.capturedAt}` : '';
    lines.push(
      `- **24h Change vs Previous Snapshot:** ${formatSignedUsd(change24hUsd)}${pctPart}${prevTime}`
    );
  } else {
    lines.push('- **24h Change vs Previous Snapshot:** unavailable (no previous snapshot with USD valuation)');
  }
  lines.push('');

  if (sortedHoldings.length === 0) {
    lines.push('No holdings above $1 found');
    lines.push('');
  } else {
    lines.push('| Token | Amount | Price (USD) | 24h Change | Value (USD) | Source |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const h of sortedHoldings.slice(0, 20)) {
      lines.push(
        `| ${escapeCell(h.symbol)} | ${escapeCell(formatAmount(h.amount))} | ${escapeCell(formatUsd(h.priceUsd))} | ${escapeCell(formatSignedPct(h.change24hPct))} | ${escapeCell(formatUsd(h.valueUsd))} | \`${escapeCell(h.source)}\` |`
      );
    }
    if (sortedHoldings.length > 20) {
      lines.push('');
      lines.push(`_Showing top 20 of ${sortedHoldings.length} holdings._`);
    }
    lines.push('');
  }

  // 3. PnL
  lines.push('## PnL');
  lines.push('');
  if (!pnl || pnl.available === false) {
    lines.push('PnL unavailable — needs CoinGecko Analyst key');
    lines.push('');
    const reason =
      pnl?.reason ||
      'CoinGecko wallet PnL endpoint (`/onchain/wallets/{address}/pnl`) requires a CoinGecko Analyst/Pro API key.';
    lines.push(`Reason: ${reason}`);
  } else {
    const attrs = pnl.data?.attributes ?? pnl.data ?? pnl;
    const realized = toFiniteNumber(
      attrs.realizedUsd ?? attrs.realized_pnl_usd ?? attrs.realizedPnlUsd
    );
    const unrealized = toFiniteNumber(
      attrs.unrealizedUsd ?? attrs.unrealized_pnl_usd ?? attrs.unrealizedPnlUsd
    );
    const totalPnl =
      toFiniteNumber(attrs.totalUsd ?? attrs.total_pnl_usd ?? attrs.totalPnlUsd) ??
      (realized !== null || unrealized !== null ? (realized ?? 0) + (unrealized ?? 0) : null);

    lines.push(`- **Realized PnL:** ${formatSignedUsd(realized)}`);
    lines.push(`- **Unrealized PnL:** ${formatSignedUsd(unrealized)}`);
    if (totalPnl !== null) {
      lines.push(`- **Total PnL:** ${formatSignedUsd(totalPnl)}`);
    }
    if (pnl.source?.endpoint) {
      lines.push(`- **Source:** \`${pnl.source.endpoint}\``);
    }
  }
  lines.push('');

  // 4. Movers & Alerts
  const alertList = Array.isArray(alerts) ? alerts : [];
  lines.push('## Movers & Alerts');
  lines.push('');
  if (alertList.length === 0) {
    lines.push('No alerts triggered in this run.');
  } else {
    for (const alert of alertList) {
      const severity = String(alert?.severity ?? 'info').toUpperCase();
      const type = alert?.type ? `\`${alert.type}\`` : '`alert`';
      const tokenPart = alert?.token ? ` **${alert.token}**` : '';
      const timePart = alert?.at ? ` (${alert.at})` : '';
      lines.push(`- **[${severity}]** ${type}${tokenPart}: ${alert?.message ?? ''}${timePart}`);
    }
  }
  lines.push('');

  // 5. News Linked to Holdings
  lines.push('## News Linked to Holdings');
  lines.push('');
  if (!news || news.available === false) {
    const reason = news?.reason || 'CoinGecko news endpoint requires a CoinGecko Analyst/Pro API key.';
    lines.push(`News unavailable — ${reason}`);
  } else {
    const rawItems = Array.isArray(news)
      ? news
      : Array.isArray(news.items)
        ? news.items
        : Array.isArray(news.data)
          ? news.data
          : [];
    const holdingsByCoinId = new Map();
    for (const h of holdings) {
      if (h.coinId) {
        holdingsByCoinId.set(String(h.coinId).toLowerCase(), h);
      }
    }

    const linkedItems = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const relatedIds = Array.isArray(item.related_coin_ids)
        ? item.related_coin_ids
        : Array.isArray(item.relatedCoinIds)
          ? item.relatedCoinIds
          : [];
      const matchedHolding =
        (item.relatedHolding ? { symbol: item.relatedHolding } : null) ??
        relatedIds
          .map((id) => holdingsByCoinId.get(String(id ?? '').toLowerCase()))
          .find(Boolean);
      if (matchedHolding) {
        linkedItems.push({ item, matchedHolding });
      }
    }

    if (linkedItems.length === 0) {
      lines.push('No recent news items linked to current holdings.');
    } else {
      for (const { item, matchedHolding } of linkedItems) {
        const headline = String(item.title ?? item.headline ?? 'Untitled news').trim();
        const headlineDisplay = item.url ? `[${headline}](${item.url})` : headline;
        const outlet = item.news_site ?? item.outlet ?? item.source ?? 'Unknown outlet';
        const published = formatPublishedAt(
          item.updated_at ?? item.published_at ?? item.publishedAt ?? item.created_at
        );
        const priceMove = extractPriceChangeSinceHeadline(item);
        const moveText =
          priceMove !== null
            ? `${formatSignedPct(priceMove)} (via \`market_chart/range\`)`
            : `unavailable${item.priceChangeReason ? ` (${item.priceChangeReason})` : ''}`;

        lines.push(
          `- **${headlineDisplay}** — ${outlet} | Published: ${published} | Holding: **${matchedHolding.symbol}** | Price change since headline: ${moveText}`
        );
      }
    }
  }

  if (insights && typeof insights === 'object') {
    const insightItems =
      insights.available === false
        ? null
        : Array.isArray(insights)
          ? insights
          : Array.isArray(insights.items)
            ? insights.items
            : Array.isArray(insights.data)
              ? insights.data
              : [];
    lines.push('');
    if (insights.available === false) {
      lines.push(`Insights unavailable — ${insights.reason || 'requires CoinGecko Analyst/Pro API key'}`);
    } else if (insightItems && insightItems.length > 0) {
      lines.push('### Market Insights');
      lines.push('');
      for (const entry of insightItems.slice(0, 5)) {
        const title = entry?.title ?? entry?.headline ?? entry?.summary ?? 'Insight';
        lines.push(`- ${title}`);
      }
    }
  }
  lines.push('');

  // 6. Market Context
  lines.push('## Market Context');
  lines.push('');
  const parsedGlobal = parseGlobalData(globalData);
  if (!parsedGlobal.available) {
    lines.push(`- **Global Market Cap:** unavailable (${parsedGlobal.reason})`);
    lines.push(`- **Global 24h Change:** unavailable (${parsedGlobal.reason})`);
    lines.push(`- **BTC Dominance:** unavailable (${parsedGlobal.reason})`);
  } else {
    lines.push(`- **Global Market Cap:** ${formatUsd(parsedGlobal.totalMarketCapUsd)}`);
    lines.push(`- **Global 24h Change:** ${formatSignedPct(parsedGlobal.marketCapChange24hPct)}`);
    lines.push(`- **BTC Dominance:** ${formatPct(parsedGlobal.btcDominancePct)}`);
  }

  const parsedMovers = parseMovers(movers);
  if (!parsedMovers.available) {
    lines.push(`- **Top 3 Gainers / Losers:** unavailable (${parsedMovers.reason})`);
  } else {
    const formatMover = (m) => {
      const sym = String(m?.symbol ?? m?.name ?? m?.id ?? 'TOKEN').toUpperCase();
      const usd = formatUsd(m?.usd ?? m?.current_price);
      const pct = formatSignedPct(m?.usd_24h_change ?? m?.price_change_percentage_24h);
      return `${sym} (${usd}, ${pct})`;
    };
    const gainersLine =
      parsedMovers.gainers.length > 0
        ? parsedMovers.gainers.map(formatMover).join('; ')
        : 'none reported';
    const losersLine =
      parsedMovers.losers.length > 0
        ? parsedMovers.losers.map(formatMover).join('; ')
        : 'none reported';
    lines.push(`- **Top 3 Gainers (24h):** ${gainersLine}`);
    lines.push(`- **Top 3 Losers (24h):** ${losersLine}`);
  }
  lines.push('');

  // 7. Data Gaps
  const { allSources, gaps } = collectSourcesAndGaps(sources, {
    pnl,
    news,
    insights,
    globalData,
    movers,
  });

  lines.push('## Data Gaps');
  lines.push('');
  if (gaps.length === 0) {
    lines.push('None — all configured sources responded.');
  } else {
    for (const gap of gaps) {
      lines.push(`- \`${gap.endpoint}\`: unavailable — ${gap.reason || 'unknown error'}`);
    }
  }
  lines.push('');

  // 8. Sources Footer
  lines.push('## Sources');
  lines.push('');
  if (allSources.length === 0) {
    lines.push('- No external endpoints recorded.');
  } else {
    for (const src of allSources) {
      const ts = src.fetchedAt ?? 'not fetched';
      const status = src.available ? 'ok' : `unavailable: ${src.reason || 'unknown'}`;
      lines.push(`- \`${src.endpoint}\` — fetchedAt: ${ts} (${status})`);
    }
  }
  lines.push('');

  // 9. Attribution
  lines.push('---');
  lines.push('');
  lines.push('Data by CoinGecko API');
  lines.push('');

  const markdown = lines.join('\n');
  const summary = {
    wallet: walletAddr,
    walletShort,
    dateWib,
    generatedAt: generatedAtIso,
    totalValueUsd,
    change24hUsd,
    change24hPct,
    holdingsCount: sortedHoldings.length,
    alertsCount: alertList.length,
    dataGapsCount: gaps.length,
    text: `${walletShort} | total: ${totalValueUsd !== null ? formatUsd(totalValueUsd) : 'n/a'} | holdings: ${sortedHoldings.length} | alerts: ${alertList.length}`,
  };

  return { markdown, summary };
}
