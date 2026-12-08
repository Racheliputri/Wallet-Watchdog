import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BALANCE_CACHE_TTL_MS,
  KEYLESS_BASE_URL,
  KEYLESS_MIN_INTERVAL_MS,
  PRICE_CACHE_TTL_MS,
  PRO_BASE_URL,
  PRO_MIN_INTERVAL_MS,
  capabilities,
  createCoinGeckoClient,
  getGlobal,
  getSimplePrice,
} from '../src/coingecko.js';

function makeJsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function createFakeClock(initialMs = 1_700_000_000_000) {
  let nowMs = initialMs;
  const sleeps = [];
  return {
    nowImpl: () => nowMs,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    advance: (ms) => {
      nowMs += ms;
    },
    sleeps,
  };
}

async function withLiveRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && (err.status === 429 || /429/.test(err.message))) {
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      return fn();
    }
    throw err;
  }
}

test('capabilities() reports keyless mode without an API key', () => {
  const prevKey = process.env.COINGECKO_API_KEY;
  delete process.env.COINGECKO_API_KEY;
  try {
    const caps = capabilities();
    assert.equal(caps.mode, 'keyless');
    assert.equal(caps.baseUrl, KEYLESS_BASE_URL);
    assert.equal(caps.hasApiKey, false);
    assert.equal(caps.minIntervalMs, KEYLESS_MIN_INTERVAL_MS);
    assert.equal(caps.endpointGroups.marketData, true);
    assert.equal(caps.endpointGroups.onchainWallets, false);
    assert.equal(caps.endpointGroups.newsAndInsights, false);
  } finally {
    if (prevKey !== undefined) {
      process.env.COINGECKO_API_KEY = prevKey;
    }
  }
});

test('client uses pro base URL and x-cg-pro-api-key header when API key is configured', async () => {
  const clock = createFakeClock();
  const seen = [];
  const client = createCoinGeckoClient({
    apiKey: 'cg-test-key-123',
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return makeJsonResponse({ solana: { usd: 150 } });
    },
  });

  const caps = client.capabilities();
  assert.equal(caps.mode, 'pro');
  assert.equal(caps.baseUrl, PRO_BASE_URL);
  assert.equal(caps.hasApiKey, true);
  assert.equal(caps.minIntervalMs, PRO_MIN_INTERVAL_MS);
  assert.equal(caps.endpointGroups.onchainWallets, true);

  const res = await client.getSimplePrice(['solana']);
  assert.equal(res.data.solana.usd, 150);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].url.startsWith(`${PRO_BASE_URL}/simple/price`));
  assert.equal(seen[0].headers['x-cg-pro-api-key'], 'cg-test-key-123');
});

test('analyst-only endpoints return { available: false, reason } on 401/403 without throwing', async () => {
  const clock = createFakeClock();
  let statusToReturn = 401;
  const client = createCoinGeckoClient({
    apiKey: null,
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
    fetchImpl: async () => makeJsonResponse({ error: 'unauthorized' }, statusToReturn),
  });

  const wallet = '11111111111111111111111111111111';
  const calls = [
    () => client.getWalletBalances(wallet),
    () => client.getWalletPnl(wallet),
    () => client.getNews({ coinId: 'solana', perPage: 10 }),
    () => client.getInsights({ perPage: 5 }),
    () => client.getTopGainersLosers(),
    () => client.getOnchainTokenPrice(['So11111111111111111111111111111111111111112']),
  ];

  for (const [idx, call] of calls.entries()) {
    statusToReturn = idx % 2 === 0 ? 401 : 403;
    const result = await call();
    assert.equal(result.available, false);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.includes(String(statusToReturn)));
  }
});

test('non-401/403 failures and 401 on public endpoints throw Error with endpoint and HTTP status', async () => {
  const clock = createFakeClock();
  const client = createCoinGeckoClient({
    apiKey: null,
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
    fetchImpl: async (url) => {
      if (url.includes('/simple/price')) {
        return makeJsonResponse({ error: 'forbidden' }, 403);
      }
      return makeJsonResponse({ error: 'server error' }, 500);
    },
  });

  await assert.rejects(
    () => client.getSimplePrice(['bitcoin']),
    (err) => err instanceof Error && err.message.includes('/simple/price') && err.message.includes('403')
  );

  await assert.rejects(
    () => client.getWalletBalances('11111111111111111111111111111111'),
    (err) =>
      err instanceof Error &&
      err.message.includes('/onchain/wallets/') &&
      err.message.includes('500')
  );
});

test('throttles requests (15s keyless, 1s pro) and retries 429 with exponential backoff', async () => {
  const clock = createFakeClock();
  let calls = 0;
  const client = createCoinGeckoClient({
    apiKey: null,
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
    retryBaseMs: 1_000,
    fetchImpl: async () => {
      calls += 1;
      if (calls <= 3) {
        return makeJsonResponse({ error: 'rate limited' }, 429);
      }
      return makeJsonResponse({ categories: [], coins: [] }, 200);
    },
  });

  const trending = await client.getTrending();
  assert.equal(calls, 4);
  assert.equal(trending.source.endpoint, '/search/trending');
  // 3 retries -> 1000, 2000, 4000ms backoff + 15000ms throttle between retry attempts
  assert.ok(clock.sleeps.includes(1_000));
  assert.ok(clock.sleeps.includes(2_000));
  assert.ok(clock.sleeps.includes(4_000));

  // Subsequent non-cached endpoint must wait at least 15s total since previous call
  const proClock = createFakeClock();
  const proClient = createCoinGeckoClient({
    apiKey: 'pro-key',
    nowImpl: proClock.nowImpl,
    sleepImpl: proClock.sleepImpl,
    fetchImpl: async () => makeJsonResponse({ data: {} }, 200),
  });
  await proClient.getGlobal();
  await proClient.getTrending();
  assert.ok(proClock.sleeps.includes(PRO_MIN_INTERVAL_MS));
});

test('caches prices for 60s and wallet balances for 5 min', async () => {
  const clock = createFakeClock();
  let fetchCount = 0;
  const urls = [];
  const client = createCoinGeckoClient({
    apiKey: 'pro-key',
    nowImpl: clock.nowImpl,
    sleepImpl: clock.sleepImpl,
    fetchImpl: async (url) => {
      fetchCount += 1;
      urls.push(url);
      return makeJsonResponse({ ok: true, count: fetchCount }, 200);
    },
  });

  const p1 = await client.getSimplePrice(['bitcoin', 'solana']);
  const p2 = await client.getSimplePrice(['bitcoin', 'solana']);
  assert.equal(fetchCount, 1);
  assert.deepEqual(p1, p2);

  clock.advance(PRICE_CACHE_TTL_MS - 1_000);
  await client.getSimplePrice(['bitcoin', 'solana']);
  assert.equal(fetchCount, 1);

  clock.advance(1_000);
  await client.getSimplePrice(['bitcoin', 'solana']);
  assert.equal(fetchCount, 2);

  const wallet = '11111111111111111111111111111111';
  await client.getWalletBalances(wallet);
  assert.equal(fetchCount, 3);
  clock.advance(BALANCE_CACHE_TTL_MS - 1_000);
  await client.getWalletBalances(wallet);
  assert.equal(fetchCount, 3);
  clock.advance(1_000);
  await client.getWalletBalances(wallet);
  assert.equal(fetchCount, 4);

  // Verify market_chart/range endpoint formatting
  await client.getMarketChartRange('solana', 1700000000, 1700086400);
  assert.ok(
    urls[urls.length - 1].includes(
      '/coins/solana/market_chart/range?vs_currency=usd&from=1700000000&to=1700086400'
    )
  );
});

test('LIVE: getSimplePrice([bitcoin, solana]) returns numbers', async () => {
  const result = await withLiveRetry(() => getSimplePrice(['bitcoin', 'solana']));
  assert.equal(typeof result.data?.bitcoin?.usd, 'number');
  assert.equal(typeof result.data?.solana?.usd, 'number');
  assert.ok(result.data.bitcoin.usd > 0);
  assert.ok(result.data.solana.usd > 0);
  assert.ok(result.source.endpoint.startsWith('/simple/price'));
  assert.ok(Date.parse(result.source.fetchedAt) > 0);
});

test('LIVE: getGlobal() returns a market-cap number', async () => {
  const result = await withLiveRetry(() => getGlobal());
  const totalUsdMarketCap = result.data?.data?.total_market_cap?.usd;
  assert.equal(typeof totalUsdMarketCap, 'number');
  assert.ok(totalUsdMarketCap > 0);
  assert.equal(result.source.endpoint, '/global');
});
