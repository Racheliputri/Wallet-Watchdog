import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createSolanaClient,
  getSolBalance,
  getTokenAccounts,
  validateAddress,
} from '../src/solana.js';

const SYSTEM_ADDRESS = '11111111111111111111111111111111';
const ADDRESS_44_CHAR = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

async function withLiveRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && (err.status === 429 || /429/.test(err.message))) {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return fn();
    }
    throw err;
  }
}

test('validateAddress rejects invalid addresses and accepts valid 32-byte base58 strings', () => {
  assert.equal(validateAddress('not-an-address'), false);
  assert.equal(validateAddress(''), false);
  assert.equal(validateAddress(null), false);
  assert.equal(validateAddress('1'.repeat(31)), false);
  assert.equal(validateAddress('1'.repeat(33)), false);
  assert.equal(validateAddress('0OIl1111111111111111111111111111111111111111'), false);
  assert.equal(validateAddress('z'.repeat(44)), false);

  assert.equal(validateAddress(SYSTEM_ADDRESS), true);
  assert.equal(validateAddress('So11111111111111111111111111111111111111112'), true);
  assert.equal(ADDRESS_44_CHAR.length, 44);
  assert.equal(validateAddress(ADDRESS_44_CHAR), true);
});

test('solana client retries once on network error and parses token + activity responses', async () => {
  let balanceAttempts = 0;
  const seenMethods = [];

  const client = createSolanaClient({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenMethods.push({ method: body.method, params: body.params });

      if (body.method === 'getBalance') {
        balanceAttempts += 1;
        if (balanceAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: body.id,
            result: { context: { slot: 12345 }, value: 2_500_000_000 },
          }),
        };
      }

      if (body.method === 'getTokenAccountsByOwner') {
        const programId = body.params[1]?.programId;
        const mint =
          programId === SPL_TOKEN_PROGRAM_ID
            ? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
            : 'Token2022Mint1111111111111111111111111111111';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              value: [
                {
                  account: {
                    data: {
                      parsed: {
                        info: {
                          mint,
                          tokenAmount: {
                            amount: '1500000',
                            decimals: 6,
                            uiAmount: 1.5,
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          }),
        };
      }

      if (body.method === 'getSignaturesForAddress') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: body.id,
            result: [
              {
                signature: '5MockSig111',
                slot: 999,
                blockTime: 1700000000,
                err: null,
              },
            ],
          }),
        };
      }

      throw new Error(`Unexpected method ${body.method}`);
    },
  });

  const balance = await client.getSolBalance(SYSTEM_ADDRESS);
  assert.equal(balanceAttempts, 2);
  assert.equal(balance.lamports, 2_500_000_000);
  assert.equal(balance.sol, 2.5);
  assert.equal(balance.source.slot, 12345);

  const tokens = await client.getTokenAccounts(SYSTEM_ADDRESS);
  assert.equal(tokens.length, 2);
  assert.deepEqual(tokens[0], {
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    amount: '1500000',
    decimals: 6,
    uiAmount: 1.5,
  });
  const tokenProgramCalls = seenMethods.filter((c) => c.method === 'getTokenAccountsByOwner');
  assert.deepEqual(
    tokenProgramCalls.map((c) => c.params[1].programId).sort(),
    [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].sort()
  );

  const activity = await client.getRecentActivity(SYSTEM_ADDRESS, 5);
  assert.deepEqual(activity, [
    {
      signature: '5MockSig111',
      slot: 999,
      blockTime: 1700000000,
      err: null,
    },
  ]);
});

test('LIVE: getSolBalance returns a number for system address', async () => {
  const result = await withLiveRetry(() => getSolBalance(SYSTEM_ADDRESS));
  assert.equal(typeof result.sol, 'number');
  assert.equal(typeof result.lamports, 'number');
  assert.ok(Number.isFinite(result.sol));
  assert.ok(result.lamports >= 0);
  assert.equal(result.source.method, 'getBalance');
});

test('LIVE: getTokenAccounts returns an array for system address', async () => {
  const accounts = await withLiveRetry(() => getTokenAccounts(SYSTEM_ADDRESS));
  assert.ok(Array.isArray(accounts));
});
