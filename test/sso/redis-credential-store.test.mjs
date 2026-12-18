import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { RenewalSessionStore } from '../../dist/session/session-storage/renewal-session-store.js';
import { resolveCredential } from '../../dist/sso/resolve-credential.js';
import { login, redisClient } from './fixtures.mjs';

async function setup(t) {
  const data = await login(t);
  const store = new RenewalSessionStore(data.redis);
  store.origin = data.binding.origin;
  const resolve = () => resolveCredential(data.binding, { ...data.provider.config, store: store.credentials });
  t.mock.timers.tick(7_200_000);
  return { ...data, store, resolve };
}

test('ordinary activity cannot extend a pending sign-in', async (t) => {
  const { store, redis, id, binding } = await setup(t);
  await redis.del(binding.key);
  await store.beginLogin(id, { cookie: {} }, randomUUID());
  const deadline = await redis.pExpireTime(binding.key);
  const pending = await store.get(id);
  await store.touch(id, pending);
  assert.equal(await redis.pExpireTime(binding.key), deadline);
});

for (const conflicts of [1, 3]) {
  test('commit sees ' + conflicts + ' concurrent session changes without repeating the provider call', async (t) => {
    const { redis, provider, resolve, read, binding } = await setup(t);
    const other = await redisClient(t);
    const expires = await redis.pExpireTime(binding.key);
    const execute = redis.eval.bind(redis);
    let attempts = 0;
    t.mock.method(redis, 'eval', async (script, args) => {
      if (provider.renewals && args.arguments?.length && attempts++ < conflicts) {
        const live = await read();
        live.loginAttempt = { origin: binding.origin, state: randomUUID(), expiresAt: Date.now() + 600_000 };
        await other.set(binding.key, JSON.stringify(live), { expiration: { type: 'KEEPTTL' } });
      }
      return execute(script, args);
    });
    assert.equal((await resolve()).kind, conflicts === 3 ? 'unavailable' : 'ready');
    assert.equal(provider.renewals, 1);
    assert.equal(attempts, conflicts === 3 ? 3 : 2);
    assert.equal(await redis.pExpireTime(binding.key), expires);
    const live = await read();
    assert.ok(live.loginAttempt);
    assert.equal(live.renewal.version, conflicts === 3 ? 1 : 2);
  });
}

test('an Express save cannot write a stale session over a successful renewal', async (t) => {
  const { store, id, resolve, read } = await setup(t);
  const stale = await store.get(id);
  assert.equal((await resolve()).kind, 'ready');
  const current = await read();
  assert.equal(current.renewal.version, 2);
  stale.page = 'previous';
  await store.set(id, stale);
  assert.ok(JSON.stringify(await read()) === JSON.stringify(current));
});

test('a stale save and touch cannot recreate a deleted login or replace its successor', async (t) => {
  const { read, seed, store, id, session, redis, binding } = await setup(t);
  const stale = await store.get(id);
  await store.destroy(id);
  await store.set(id, stale);
  await store.touch(id, stale);
  assert.equal(await redis.exists(binding.key), 0);
  session.renewal.loginContext = randomUUID();
  await seed();
  const successorExpiry = await redis.pExpireTime(binding.key);
  await store.set(id, stale);
  await store.touch(id, stale);
  assert.equal((await read()).renewal.loginContext, session.renewal.loginContext);
  assert.equal(await redis.pExpireTime(binding.key), successorExpiry);
});

test('activity only extends the TTL when a renewal races the touch', async (t) => {
  const { id, store, redis, binding, session } = await setup(t);
  const loaded = await store.get(id);
  // Preserve the exact stored bytes, including whitespace a whole-session rewrite would remove.
  session.renewal.version++;
  const newer = JSON.stringify(session, null, 2);
  const execute = redis.eval.bind(redis);
  let changed = false;
  t.mock.method(redis, 'eval', async (script, args) => {
    if (args.arguments?.length && !changed) {
      changed = true;
      await redis.set(binding.key, newer, { expiration: { type: 'EX', value: 5 } });
    }
    return execute(script, args);
  });
  await store.touch(id, loaded);
  assert.ok((await redis.get(binding.key)) === newer);
  assert.ok((await redis.ttl(binding.key)) >= 86_399);
});

test('a fresh ID is required, with the store prefix and connect-redis TTL', async (t) => {
  const { session, redis, binding, id, store } = await setup(t);
  await assert.rejects(store.createLogin(id, session));
  await redis.del(binding.key);
  store.prefix = randomUUID();
  const key = store.prefix + id;
  await store.createLogin(id, session);
  assert.equal(await redis.exists(binding.key), 0);
  assert.equal((await store.get(id)).renewal.version, 1);
  assert.ok((await redis.ttl(key)) > 86395);
  await redis.expire(key, 10);
  await store.touch(id, session);
  assert.ok((await redis.ttl(key)) > 86395);
  await store.destroy(id);
  assert.equal(await redis.exists(key), 0);
});

test('disabled or foreign origins cannot load renewable sessions', async (t) => {
  const { store, id, binding } = await setup(t);
  for (const origin of [undefined, binding.origin + ':5200']) {
    store.origin = origin;
    assert.ok(!(await store.get(id)));
  }
});

test('a delayed read is bounded and never starts a renewal', async (t) => {
  const { redis, resolve, provider } = await setup(t);
  const execute = redis.eval.bind(redis);
  t.mock.method(redis, 'eval', async (...args) => {
    await wait(2150);
    return execute(...args);
  });
  const start = performance.now();
  assert.equal((await resolve()).kind, 'unavailable');
  assert.ok(performance.now() - start < 2130);
  await wait(200);
  assert.equal(provider.renewals, 0);
});

test('initial insertion cannot arrive in Redis after the operation timed out', async (t) => {
  const { store, session, id, redis, binding } = await setup(t);
  await redis.del(binding.key);
  const execute = redis.eval.bind(redis);
  const gate = Promise.withResolvers();
  t.mock.method(redis, 'eval', async (script, args) => {
    if (args.arguments?.length) await gate.promise;
    return execute(script, args);
  });
  await assert.rejects(store.createLogin(id, session));
  await wait(30);
  gate.resolve();
  await wait(100);
  assert.equal(await redis.exists(binding.key), 0);
});

test('a queued publish cannot land after its operation deadline', async (t) => {
  const { redis, provider, resolve, read } = await setup(t);
  const gate = Promise.withResolvers();
  const execute = redis.eval.bind(redis);
  t.mock.method(redis, 'eval', async (script, args) => {
    if (provider.renewals && args.arguments?.length) await gate.promise;
    return execute(script, args);
  });
  assert.equal((await resolve()).kind, 'unavailable');
  await wait(30);
  gate.resolve();
  await wait(100);
  assert.equal((await read()).renewal.version, 1);
});

test('failure of the final Express touch cannot turn success into a failed write', async (t) => {
  const { store, id, session } = await setup(t);
  store.client.destroy();
  const error = await new Promise((resolve) => store.touch(id, session, resolve));
  assert.ok(!error);
});

test('a claimed login is rechecked before starting the provider request', async (t) => {
  const { resolve, redis, binding, store, provider } = await setup(t);
  const claim = store.credentials.claim.bind(store.credentials);
  t.mock.method(store.credentials, 'claim', async (...args) => {
    const won = await claim(...args);
    await redis.del(binding.key);
    return won;
  });
  assert.equal((await resolve()).kind, 'sign-in');
  assert.equal(provider.renewals, 0);
});

test('a delayed comparison cannot invalidate the session after its lease deadline', async (t) => {
  const { store, redis, binding, session, seed, read } = await setup(t);
  const snapshot = await store.credentials.read(binding.key);
  session.renewal.renewalLock = { owner: randomUUID(), expiresAt: snapshot.now + 60 };
  await seed();
  const execute = redis.eval.bind(redis);
  t.mock.method(redis, 'eval', async (script, args) => {
    if (args.arguments?.length) await wait(100);
    return execute(script, args);
  });
  await assert.rejects(
    store.credentials.complete(binding, session.renewal, { kind: 'sign-in' }, performance.now() + 1000),
  );
  assert.equal((await read()).renewal.version, 1);
});

test('only a new login for the configured origin can be inserted', async (t) => {
  const { id, binding, store, session, redis } = await setup(t);
  await redis.del(binding.key);
  for (const change of [
    { origin: binding.origin + ':4200' },
    { version: 2 },
    { loginContext: '' },
    { retryAtMs: 1 },
    { renewalLock: { owner: randomUUID(), expiresAt: Date.now() } },
  ]) {
    await assert.rejects(store.createLogin(id, { ...session, renewal: { ...session.renewal, ...change } }));
    assert.equal(await redis.exists(binding.key), 0);
  }
});
