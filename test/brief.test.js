import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generateBrief } from '../src/brief.js';

const WALLET = 'Demo1111111111111111111111111111111111111111';

function snapshot(overrides = {}) {
  return {
    wallet: WALLET,
    capturedAt: '2026-12-08T08:00:00.000Z',
    holdings: [
      {
        symbol: 'SOL',
        name: 'Solana',
        mint: 'So11111111111111111111111111111111111111112',
        coinId: 'solana',
        amount: 12.5,
        priceUsd: 60,
        valueUsd: 750,
        change24hPct: 2.5,
        source: '/onchain/wallets/balances',
      },
      {
        symbol: 'USDC',
        name: 'USD Coin',
        mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        coinId: 'usd-coin',
        amount: 850,
        priceUsd: 1,
        valueUsd: 850,
        change24hPct: 0,
        source: '/onchain/wallets/balances',
      },
    ],
    totalValueUsd: 1600,
    ...overrides,
  };
}

function prices() {
  return {
    data: {
      solana: { usd: 60, usd_24h_change: 2.5, usd_market_cap: 30000000000 },
      'usd-coin': { usd: 1, usd_24h_change: 0, usd_market_cap: 50000000000 },
    },
    source: { endpoint: '/simple/price', fetchedAt: '2026-12-08T08:00:00.000Z' },
  };
}

test('brief contains all sections and attribution', () => {
  const { markdown, summary } = generateBrief({
    wallet: WALLET,
    snapshot: snapshot(),
    prevSnapshot: null,
    pnl: { available: false, reason: 'needs Analyst key' },
    news: { available: false, reason: 'needs Analyst key' },
    globalData: {
      data: {
        total_market_cap: { usd: 1700000000000 },
        total_volume: { usd: 90000000000 },
        market_cap_percentage: { btc: 52.1 },
      },
      source: { endpoint: '/global', fetchedAt: '2026-12-08T08:00:00.000Z' },
    },
    prices: prices(),
    movers: null,
    alerts: [{ type: 'holding_move', severity: 'warning', message: 'SOL moved +2.50% in 24h', at: '2026-12-08T08:00:00.000Z' }],
    sources: [{ endpoint: '/simple/price', fetchedAt: '2026-12-08T08:00:00.000Z', available: true }],
    generatedAt: '2026-12-08T08:00:00.000Z',
  });

  for (const section of [
    '## Portfolio Summary',
    '## PnL',
    '## Movers & Alerts',
    '## News Linked to Holdings',
    '## Market Context',
    '## Data Gaps',
    '## Sources',
  ]) {
    assert.ok(markdown.includes(section), `missing section: ${section}`);
  }
  assert.ok(markdown.includes('Data by CoinGecko API'));
  assert.ok(markdown.includes('SOL'));
  assert.ok(markdown.includes('$1,600.00'));
  assert.equal(summary.totalValueUsd, 1600);
  assert.equal(summary.holdingsCount, 2);
  assert.equal(summary.alertsCount, 1);
});

test('brief marks missing PnL as unavailable instead of inventing numbers', () => {
  const { markdown } = generateBrief({
    wallet: WALLET,
    snapshot: snapshot(),
    pnl: null,
    prices: prices(),
    generatedAt: '2026-12-08T08:00:00.000Z',
  });
  assert.ok(markdown.includes('PnL unavailable'));
  assert.ok(!markdown.includes('realized') || markdown.includes('unavailable'));
});

test('brief renders empty holdings gracefully', () => {
  const { markdown, summary } = generateBrief({
    wallet: WALLET,
    snapshot: snapshot({ holdings: [], totalValueUsd: 0 }),
    prices: prices(),
    generatedAt: '2026-12-08T08:00:00.000Z',
  });
  assert.ok(markdown.includes('No holdings above $1 found'));
  assert.equal(summary.holdingsCount, 0);
});

test('brief links news to holdings and ignores unlinked news', () => {
  const { markdown } = generateBrief({
    wallet: WALLET,
    snapshot: snapshot(),
    news: {
      data: [
        {
          title: 'Solana validators approve big upgrade',
          news_site: 'CoinDesk',
          url: 'https://example.com/sol-upgrade',
          updated_at: '2026-12-08T06:00:00.000Z',
          related_coin_ids: ['solana'],
        },
        {
          title: 'Some unrelated coin pumps',
          news_site: 'Blog',
          updated_at: '2026-12-08T06:00:00.000Z',
          related_coin_ids: ['unrelated-coin'],
        },
      ],
      source: { endpoint: '/news', fetchedAt: '2026-12-08T08:00:00.000Z' },
    },
    prices: prices(),
    generatedAt: '2026-12-08T08:00:00.000Z',
  });
  assert.ok(markdown.includes('Solana validators approve big upgrade'));
  assert.ok(markdown.includes('SOL'));
  assert.ok(!markdown.includes('Some unrelated coin pumps'));
});

test('brief computes 24h change vs previous snapshot', () => {
  const prev = snapshot({ totalValueUsd: 1500, capturedAt: '2026-12-07T08:00:00.000Z' });
  const { summary } = generateBrief({
    wallet: WALLET,
    snapshot: snapshot(),
    prevSnapshot: prev,
    prices: prices(),
    generatedAt: '2026-12-08T08:00:00.000Z',
  });
  assert.equal(summary.change24hUsd, 100);
  assert.ok(Math.abs(summary.change24hPct - (100 / 1500) * 100) < 0.01);
});
