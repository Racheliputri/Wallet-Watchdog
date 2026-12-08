import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluateAlerts } from '../src/alerts.js';

const WALLET = 'Demo1111111111111111111111111111111111111111';
const NOW = '2026-12-08T08:00:00.000Z';

function snap(holdings, totalValueUsd, capturedAt = NOW) {
  return { wallet: WALLET, capturedAt, holdings, totalValueUsd };
}

const sol = (change24hPct, valueUsd = 750) => ({
  symbol: 'SOL',
  name: 'Solana',
  mint: 'So11111111111111111111111111111111111111112',
  coinId: 'solana',
  amount: 12.5,
  priceUsd: 60,
  valueUsd,
  change24hPct,
});

const usdc = (valueUsd = 850) => ({
  symbol: 'USDC',
  name: 'USD Coin',
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  coinId: 'usd-coin',
  amount: 850,
  priceUsd: 1,
  valueUsd,
  change24hPct: 0,
});

test('holding move at or above threshold fires a warning', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(6.2), usdc()], 1600),
    prevSnapshot: null,
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  const move = alerts.find((a) => a.type === 'holding_move');
  assert.ok(move, 'expected holding_move alert');
  assert.equal(move.severity, 'warning');
  assert.equal(move.token, 'SOL');
});

test('holding move below threshold does not fire', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(2.0), usdc()], 1600),
    prevSnapshot: null,
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  assert.equal(alerts.filter((a) => a.type === 'holding_move').length, 0);
});

test('new token in wallet fires token_added', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(1), usdc(), { symbol: 'JUP', coinId: 'jupiter-exchange-solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', amount: 420, priceUsd: 0.5, valueUsd: 210, change24hPct: 1 }], 1810),
    prevSnapshot: snap([sol(1), usdc()], 1600, '2026-12-07T08:00:00.000Z'),
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  const added = alerts.find((a) => a.type === 'token_added');
  assert.ok(added, 'expected token_added alert');
  assert.equal(added.token, 'JUP');
});

test('token leaving the wallet fires token_removed', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(1)], 750),
    prevSnapshot: snap([sol(1), usdc()], 1600, '2026-12-07T08:00:00.000Z'),
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  const removed = alerts.find((a) => a.type === 'token_removed');
  assert.ok(removed, 'expected token_removed alert');
  assert.equal(removed.token, 'USDC');
});

test('portfolio swing of 10%+ fires an important alert', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(1, 900), usdc(850)], 1750),
    prevSnapshot: snap([sol(1, 650), usdc(850)], 1500, '2026-12-07T08:00:00.000Z'),
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  const swing = alerts.find((a) => a.type === 'portfolio_swing');
  assert.ok(swing, 'expected portfolio_swing alert');
  assert.equal(swing.severity, 'important');
});

test('dedup suppresses the same alert within 24h but allows it after', () => {
  const base = {
    snapshot: snap([sol(6.2), usdc()], 1600),
    prevSnapshot: null,
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  };
  const recent = [{ type: 'holding_move', token: 'SOL', at: '2026-12-08T02:00:00.000Z' }];
  const suppressed = evaluateAlerts({ ...base, recentAlerts: recent });
  assert.equal(suppressed.filter((a) => a.type === 'holding_move').length, 0);

  const old = [{ type: 'holding_move', token: 'SOL', at: '2026-12-06T08:00:00.000Z' }];
  const allowed = evaluateAlerts({ ...base, recentAlerts: old });
  assert.equal(allowed.filter((a) => a.type === 'holding_move').length, 1);
});

test('news matching a holding fires news_match', () => {
  const alerts = evaluateAlerts({
    snapshot: snap([sol(1), usdc()], 1600),
    prevSnapshot: null,
    news: {
      data: [
        { title: 'Solana upgrade goes live', related_coin_ids: ['solana'] },
        { title: 'Unrelated coin news', related_coin_ids: ['other-coin'] },
      ],
    },
    config: { alertMovePct: 5, alertPnlUsd: 100, now: NOW },
  });
  const newsAlerts = alerts.filter((a) => a.type === 'news_match');
  assert.equal(newsAlerts.length, 1);
  assert.ok(newsAlerts[0].message.includes('Solana upgrade goes live'));
});

test('no snapshot returns an empty list', () => {
  assert.deepEqual(evaluateAlerts({ snapshot: null }), []);
});
