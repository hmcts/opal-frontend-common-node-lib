import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import { RedisCacheReadError } from '../../dist/services/redis-service.js';
import { getUserState } from '../../dist/user-state/index.js';

const cacheKey = 'user-state:fixture';
const userState = { cache_name: cacheKey, user_id: 'fixture' };
const unavailable = { message: 'Unable to retrieve user state from cache' };

function setup(t, { reads = [], keys = [cacheKey], ttl = 5000, deadlineOffset = 30_000 } = {}) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  const readCache = t.mock.fn(async () => {
    const next = reads.shift();
    if (next instanceof Error) throw next;
    return next ?? null;
  });
  const getCacheKey = t.mock.fn(() => keys.shift());
  const res = {
    header: t.mock.fn(),
    status: t.mock.fn(() => res),
    sendStatus: t.mock.fn(),
    send: t.mock.fn(),
    json: t.mock.fn(),
  };
  return {
    res,
    readCache,
    getCacheKey,
    run: () =>
      getUserState({
        req: {
          session: {
            securityToken: { access_token: `header.${payload}.signature` },
            absoluteExpiresAt: new Date(Date.now() + deadlineOffset).toISOString(),
          },
        },
        res,
        app: {},
        opalUserServiceUrl: 'https://user-service.example.invalid',
        opalUserServiceConfig: { userStateUrl: '/user-state', retryAttempts: 1 },
        userStateConfiguration: { tokenClaim: 'oid', cacheKeyPrefix: 'user-state:' },
        redisService: { getCacheKey, getCachedJsonObject: readCache, getCacheTtlInMilliseconds: async () => ttl },
      }),
  };
}

function calls(mock) {
  return mock.mock.calls.map(({ arguments: args }) => args);
}

test('rejects a session past its deadline before looking up user state', async (t) => {
  const { run, res, getCacheKey } = setup(t, { deadlineOffset: -1_000 });
  await run();
  assert.deepEqual(calls(res.sendStatus), [[401]]);
  assert.equal(getCacheKey.mock.callCount(), 0);
});

test('serves cached user state with its TTL and skips the user service', async (t) => {
  const downstream = t.mock.method(axios, 'get', async () => assert.fail('unexpected user service request'));
  const { run, res } = setup(t, { reads: [userState] });
  await run();
  assert.deepEqual(calls(res.status), [[200]]);
  assert.deepEqual(calls(res.json), [[userState]]);
  assert.deepEqual(calls(res.header), [
    ['Cache-Control', 'no-store, must-revalidate'],
    ['X-OPAL-User-State-Cache-Source', 'redis-hit'],
    ['X-OPAL-User-State-Cache-TTL-Ms', '5000'],
  ]);
  assert.equal(downstream.mock.callCount(), 0);
});

test('reads repopulated Redis state after a successful user service response', async (t) => {
  const downstream = t.mock.method(axios, 'get', async () => ({ status: 200, data: {} }));
  const { run, res, readCache } = setup(t, { reads: [null, userState], keys: [cacheKey, cacheKey], ttl: null });
  await run();
  assert.equal(downstream.mock.callCount(), 1);
  assert.equal(readCache.mock.callCount(), 2);
  assert.deepEqual(calls(res.status), [[200]]);
  assert.deepEqual(calls(res.json), [[userState]]);
  assert.deepEqual(calls(res.header), [
    ['Cache-Control', 'no-store, must-revalidate'],
    ['X-OPAL-User-State-Cache-Source', 'redis-repopulated'],
  ]);
});

for (const [description, keys, reads, status] of [
  ['initial cache read fails', [cacheKey], [new RedisCacheReadError()], 503],
  ['repopulated cache read fails', [cacheKey, cacheKey], [null, new RedisCacheReadError()], 503],
  ['cache stays empty after a successful fetch', [cacheKey, cacheKey], [null, null], 502],
]) {
  test(`reports an error when the ${description}`, async (t) => {
    t.mock.method(axios, 'get', async () => ({ status: 200, data: {} }));
    const { run, res } = setup(t, { keys, reads });
    await run();
    assert.deepEqual(calls(res.status), [[status]]);
    assert.deepEqual(calls(res.send), [[unavailable]]);
  });
}

test('rejects a token if no cache key can be derived', async (t) => {
  const { run, res, readCache } = setup(t, { keys: [] });
  await run();
  assert.deepEqual(calls(res.sendStatus), [[401]]);
  assert.equal(readCache.mock.callCount(), 0);
});

for (const data of [{ reason: 'denied' }, undefined]) {
  test(`preserves a non-success downstream status ${data ? 'with' : 'without'} a body`, async (t) => {
    t.mock.method(axios, 'get', async () => ({ status: 403, data }));
    const { run, res, readCache } = setup(t);
    await run();
    assert.equal(readCache.mock.callCount(), 1);
    if (data) {
      assert.deepEqual(calls(res.status), [[403]]);
      assert.deepEqual(calls(res.send), [[data]]);
    } else {
      assert.deepEqual(calls(res.sendStatus), [[403]]);
    }
  });
}
