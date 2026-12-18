import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { TokenCache } from '@azure/msal-node';
import { RenewalSessionStore } from '../../dist/session/session-storage/renewal-session-store.js';
import { RedisCredentialStore } from '../../dist/sso/cache/redis-credential-store.js';
import { resolveCredential } from '../../dist/sso/resolve-credential.js';
import { holdRenewal, login, redisClient } from './fixtures.mjs';

async function setup(t) {
  const data = await login(t);
  t.mock.timers.tick(7_200_000);
  const deps = { ...data.provider.config, store: new RedisCredentialStore(data.redis) };
  return { ...data, deps, resolve: (binding = data.binding) => resolveCredential(binding, deps) };
}

async function time(redis) {
  const [s, us] = await redis.sendCommand(['TIME']);
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

test(
  'two pods share one exchange and a restarted client renews with the rotated cache',
  { timeout: 6000 },
  async (t) => {
    const { provider, binding, resolve, redis, read } = await setup(t);
    const second = await redisClient(t);
    // A short-lived replacement is already inside the renewal window. Waiters still share it.
    provider.expiresIn = 180;
    const gate = holdRenewal(provider);
    const first = resolve();
    await gate.started;
    const { renewal } = await read();
    assert.ok(renewal.renewalLock.expiresAt - (await time(redis)) > 14000);
    const deps = { ...provider.config, store: new RedisCredentialStore(second) };
    const observed = Promise.withResolvers();
    const readSecond = deps.store.read.bind(deps.store);
    t.mock.method(deps.store, 'read', async (...args) => {
      const live = await readSecond(...args);
      observed.resolve();
      return live;
    });
    const other = resolveCredential(binding, deps);
    await observed.promise;
    assert.equal(provider.renewals, 1);
    gate.release();
    const [a, b] = await Promise.all([first, other]);
    assert.equal(a.kind, 'ready');
    assert.ok(b.kind === 'ready' && a.bearer === b.bearer);
    assert.equal(provider.renewals, 1);
    const stored = (await read()).renewal;
    assert.equal(stored.version, 2);
    assert.equal(stored.renewalLock, undefined);
    assert.ok(stored.credentials.cache !== renewal.credentials.cache);
    second.destroy();
    t.mock.timers.tick(7_200_000);
    const restarted = new RedisCredentialStore(await redisClient(t));
    assert.equal((await resolveCredential(binding, { ...deps, store: restarted })).kind, 'ready');
    assert.equal(provider.renewals, 2);
    assert.equal((await read()).renewal.version, 3);
  },
);

for (const outcome of ['retry delay', 'active lease']) {
  test('a waiting write honours a newer ' + outcome, { timeout: 5000 }, async (t) => {
    const { provider, binding, resolve, read } = await setup(t);
    provider.expiresIn = 180;
    const first = holdRenewal(provider);
    const owner = resolve();
    await first.started;

    // Pause the waiter between observing version 1 and checking who now owns version 2.
    const store = new RedisCredentialStore(await redisClient(t));
    const observed = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const reread = Promise.withResolvers();
    const readLive = store.read.bind(store);
    t.mock.method(store, 'read', async (...args) => {
      const snapshot = await readLive(...args);
      if (snapshot.session?.renewal.version === 1) {
        observed.resolve();
        await resume.promise;
      } else reread.resolve();
      return snapshot;
    });
    const waiting = resolveCredential(binding, { ...provider.config, store });
    await observed.promise;
    first.release();
    assert.equal((await owner).kind, 'ready');

    const retry = outcome === 'retry delay';
    const second = holdRenewal(provider);
    provider.response = () =>
      retry
        ? Response.json({}, { status: 429, headers: { 'Retry-After': '120' } })
        : Response.json({ error: 'invalid_grant' }, { status: 400 });
    const next = resolve();
    await second.started;
    if (retry) {
      second.release();
      assert.equal((await next).kind, 'unavailable');
    }
    const { renewal } = await read();
    assert.equal(renewal.version, 2);
    assert.ok(retry ? renewal.retryAtMs : renewal.renewalLock);

    resume.resolve();
    await reread.promise;
    if (!retry) second.release();
    const expected = retry ? 'unavailable' : 'sign-in';
    assert.equal((await waiting).kind, expected);
    assert.equal((await next).kind, expected);
    assert.equal(provider.renewals, 2);
  });
}

test('a slower pod honours the shared retry delay on warm and live reads', async (t) => {
  const { provider, binding, redis, id } = await login(t);
  const sessions = new RenewalSessionStore(redis);
  sessions.origin = binding.origin;
  const deps = { ...provider.config, store: sessions.credentials };
  t.mock.timers.tick(600_000);
  provider.response = () => Response.json({}, { status: 429, headers: { 'Retry-After': '120' } });
  assert.equal((await resolveCredential(binding, deps)).kind, 'unavailable');
  const { renewal } = await sessions.get(id);
  const slower = { ...deps, now: () => Date.now() - 10 };
  const warm = await resolveCredential(binding, slower, renewal);
  const live = await resolveCredential(binding, slower);
  assert.deepEqual([warm.kind, live.kind], ['unavailable', 'unavailable']);
  assert.equal(provider.renewals, 1);
});

test('a slower pod waits for the active lease on a preloaded session', { timeout: 5000 }, async (t) => {
  const { provider, binding, redis, id } = await login(t);
  const sessions = new RenewalSessionStore(redis);
  sessions.origin = binding.origin;
  const deps = { ...provider.config, store: sessions.credentials };
  t.mock.timers.tick(600_000);
  const gate = holdRenewal(provider);
  const owner = resolveCredential(binding, deps);
  await gate.started;
  const { renewal } = await sessions.get(id);
  const waiter = resolveCredential(binding, { ...deps, now: () => Date.now() - 10 }, renewal);
  gate.release();
  const [a, b] = await Promise.all([owner, waiter]);
  assert.ok(a.kind === 'ready' && b.kind === 'ready' && b.bearer === a.bearer);
  assert.equal(provider.renewals, 1);
});

test('an unreadable cache blocks loading, warm reuse and live resolution before renewal', async (t) => {
  const { provider, binding, redis, id, session, seed } = await login(t);
  const sessions = new RenewalSessionStore(redis);
  sessions.origin = binding.origin;
  const deps = { ...provider.config, store: sessions.credentials };
  const { renewal } = await sessions.get(id);
  const snapshot = JSON.parse(renewal.credentials.cache);
  const noAccount = JSON.stringify({ ...snapshot, Account: {} });
  const noGrants = JSON.stringify({ ...snapshot, RefreshToken: {} });
  const brokenRecords = ['Account', 'RefreshToken', 'IdToken', 'AccessToken', 'AppMetadata'].flatMap((section) =>
    [null, {}].map((entry) => JSON.stringify({ ...snapshot, [section]: { entry } })),
  );
  Object.values(snapshot.Account)[0].tenantProfiles = ['{'];
  const brokenProfile = JSON.stringify(snapshot);
  for (const cache of [null, '{', 'null', '[]', '{}', noAccount, noGrants, ...brokenRecords, brokenProfile]) {
    session.renewal.credentials.cache = cache;
    renewal.credentials.cache = cache;
    await seed();
    const warm = await resolveCredential(binding, deps, renewal);
    const live = await resolveCredential(binding, deps);
    assert.deepEqual([warm.kind, live.kind], ['sign-in', 'sign-in']);
    assert.ok(!(await sessions.get(id)));
  }
  assert.equal(provider.renewals, 0);
});

async function warmRead(t) {
  const { provider, binding, redis, id } = await login(t);
  const sessions = new RenewalSessionStore(redis);
  sessions.origin = binding.origin;
  const { renewal } = sessions.createSession({ sessionID: id, sessionStore: sessions }, await sessions.get(id));
  const deps = { ...provider.config, store: sessions.credentials };
  return { provider, binding, redis, renewal, deps };
}

test('a warm read needs neither a second Redis read nor a lock and rejects mismatched context', async (t) => {
  const { provider, binding, redis, renewal, deps } = await warmRead(t);
  const calls = t.mock.method(redis, 'eval');
  const result = await resolveCredential(binding, deps, renewal);
  assert.ok(result.kind === 'ready' && result.bearer === renewal.credentials.accessToken);
  assert.equal((await resolveCredential({ ...binding, loginContext: randomUUID() }, deps, renewal)).kind, 'sign-in');
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(provider.renewals, 0);
});

for (const [label, otherKey] of [
  ['different session ID', () => 'sess:' + randomUUID()],
  ['different prefix', (key) => 'another:' + key.slice('sess:'.length)],
  ['missing key', () => ''],
]) {
  test('a warm read cannot return the loaded bearer for a ' + label, async (t) => {
    const { provider, binding, renewal, deps } = await warmRead(t);
    const result = await resolveCredential({ ...binding, key: otherKey(binding.key) }, deps, renewal);
    assert.equal(result.kind, 'sign-in');
    assert.equal(provider.renewals, 0);
  });
}

test('a warm read of a serialised copy must consult the live Redis record', async (t) => {
  const { redis, binding, renewal, deps } = await warmRead(t);
  const json = JSON.stringify(renewal);
  assert.ok(!json.includes(binding.key));
  const copy = JSON.parse(json);
  assert.equal((await resolveCredential(binding, deps, copy)).kind, 'ready');
  await redis.del(binding.key);
  assert.equal((await resolveCredential(binding, deps, copy)).kind, 'sign-in');
});

test('missing, foreign and replaced logins never initiate an exchange', async (t) => {
  const { binding, resolve, provider, redis } = await setup(t);
  for (const changed of [{ origin: binding.origin + ':4321' }, { loginContext: randomUUID() }]) {
    assert.equal((await resolve({ ...binding, ...changed })).kind, 'sign-in');
  }
  await redis.del(binding.key);
  assert.equal((await resolve()).kind, 'sign-in');
  assert.equal(provider.renewals, 0);
});

for (const action of ['logout', 'expiry', 'takeover', 'new login', 'new version']) {
  test('pending result is discarded after ' + action, { timeout: 5000 }, async (t) => {
    const { provider, resolve, redis, binding, read, seed } = await setup(t);
    const gate = holdRenewal(provider);
    const pending = resolve();
    await gate.started;
    const live = await read();
    if (action === 'logout') await redis.del(binding.key);
    else if (action === 'expiry') {
      await redis.pExpire(binding.key, 1);
      await wait(10);
    } else {
      if (action === 'takeover') live.renewal.renewalLock.owner = randomUUID();
      if (action === 'new login') live.renewal.loginContext = randomUUID();
      if (action === 'new version') live.renewal.version++;
      await seed(live);
    }
    const expected = await redis.get(binding.key);
    gate.release();
    const result = await pending;
    assert.notEqual(result.kind, 'ready');
    if (action === 'logout' || action === 'expiry') assert.equal(result.kind, 'sign-in');
    assert.ok((await redis.get(binding.key)) === expected);
    if (action === 'logout' || action === 'expiry') assert.equal(await redis.exists(binding.key), 0);
  });
}

test('a crashed owner can be replaced after its Redis lease expires', async (t) => {
  const { session, redis, resolve, seed, read } = await setup(t);
  session.renewal.renewalLock = { owner: randomUUID(), expiresAt: (await time(redis)) - 1 };
  await seed();
  assert.equal((await resolve()).kind, 'ready');
  assert.equal((await read()).renewal.version, 2);
});

test('a bearer that expired during commit is never returned', async (t) => {
  const { resolve, deps } = await setup(t);
  const complete = deps.store.complete.bind(deps.store);
  t.mock.method(deps.store, 'complete', async (...args) => {
    const result = await complete(...args);
    t.mock.timers.tick(7_200_000);
    return result;
  });
  assert.equal((await resolve()).kind, 'unavailable');
});

for (const [label, status, body, delay] of [
  ['JSON', 429, '{}', 120000],
  ['OAuth error', 429, JSON.stringify({ error: 'temporarily_unavailable' }), 120000],
  ['empty', 429, '', 1000],
  ['HTML', 429, '<html></html>', 1000],
  ['gateway', 503, '{}', 60000],
]) {
  test(label + ' ' + status + ' shares the available SDK delay and retains the login', async (t) => {
    const { redis, provider, resolve, binding, session, read } = await setup(t);
    provider.response = () => new Response(body, { status, headers: status === 429 ? { 'Retry-After': '120' } : {} });
    const start = await time(redis);
    assert.equal((await resolve()).kind, 'unavailable');
    const { renewal } = await read();
    assert.ok(renewal.retryAtMs >= start + delay - 5 && renewal.retryAtMs <= (await time(redis)) + delay + 5);
    assert.equal(renewal.renewalLock, undefined);
    assert.ok(renewal.credentials.cache === session.renewal.credentials.cache);
    const other = new RedisCredentialStore(await redisClient(t));
    assert.equal((await resolveCredential(binding, { ...provider.config, store: other })).kind, 'unavailable');
    assert.equal(provider.renewals, 1);
  });
}

for (const kind of ['sign-in', 'identity-changed']) {
  test(kind + ' invalidates the live login even if MSAL supplies a throttle', async (t) => {
    const { redis, binding, provider, resolve } = await setup(t);
    if (kind === 'sign-in')
      provider.response = () =>
        Response.json({ error: 'invalid_grant' }, { status: 429, headers: { 'retry-after': '120' } });
    else provider.claims.sub = randomUUID();
    assert.equal((await resolve()).kind, kind);
    assert.equal(await redis.exists(binding.key), 0);
  });
}

test('a denial arriving after a successor has taken over cannot sign it out', { timeout: 5000 }, async (t) => {
  const { read, provider, resolve, seed } = await setup(t);
  const gate = holdRenewal(provider);
  provider.response = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  const pending = resolve();
  await gate.started;
  const live = await read();
  live.renewal.renewalLock.owner = randomUUID();
  await seed(live);
  gate.release();
  assert.equal((await pending).kind, 'unavailable');
  assert.ok((await read()).renewal.renewalLock.owner === live.renewal.renewalLock.owner);
});

test(
  'the caller stops after ten seconds while the SDK can continue beyond the 15s lease',
  { timeout: 20000 },
  async (t) => {
    const { provider, resolve, read } = await setup(t);
    const gate = holdRenewal(provider);
    const start = performance.now();
    const pending = resolve();
    const signal = await gate.started;
    assert.equal((await pending).kind, 'unavailable');
    assert.ok(performance.now() - start >= 9900 && performance.now() - start < 11500);
    await wait(5100);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    gate.release();
    await wait(40);
    assert.equal((await read()).renewal.version, 1);
  },
);

for (const [name, damage] of [
  ['version', (login) => delete login.version],
  ['lock', (login) => (login.renewalLock = {})],
  ['retry time', (login) => (login.retryAtMs = 'later')],
  ['credential', (login) => delete login.credentials],
  ['expiry', (login) => delete login.credentials.expiresAtMs],
  ['renewal time', (login) => delete login.credentials.renewAtMs],
]) {
  test('rejects invalid ' + name + ' before any renewal', async (t) => {
    const { provider, resolve, session, seed } = await setup(t);
    damage(session.renewal);
    await seed();
    assert.equal((await resolve()).kind, 'sign-in');
    assert.equal(provider.renewals, 0);
  });
}

test('expiry in transit preserves the rotated cache for a deliberate retry', async (t) => {
  const { provider, session, resolve, read } = await setup(t);
  provider.claims.exp = Math.floor(Date.now() / 1000) + 1;
  provider.alterTokens = () => t.mock.timers.tick(1200);
  const expired = await resolve();
  assert.equal(expired.kind, 'unavailable');
  const { renewal } = await read();
  assert.equal(renewal.version, 2);
  assert.equal(renewal.renewalLock, undefined);
  assert.ok(renewal.credentials.cache !== session.renewal.credentials.cache);
  assert.equal(provider.renewals, 1);
  delete provider.claims.exp;
  delete provider.alterTokens;
  assert.equal((await resolve()).kind, 'ready');
  assert.equal(provider.renewals, 2);
  assert.equal((await read()).renewal.version, 3);
});

test('a malformed saved bearer cannot spend a valid refresh grant', async (t) => {
  const { provider, session, seed, resolve } = await setup(t);
  session.renewal.credentials.accessToken = randomUUID();
  await seed();
  assert.equal((await resolve()).kind, 'sign-in');
  assert.equal(provider.renewals, 0);
});

for (const [lifetime, lookupMs, shortJwt = false] of [
  [0, 0],
  [0, 1],
  [undefined, 0],
  [undefined, 1],
  [1, 0],
  [1, 1],
  [3600, 1, true],
]) {
  const description = shortJwt ? 'an earlier JWT expiry' : `expires_in=${lifetime}`;
  test(`MSAL lifetime with ${description} and a ${lookupMs} ms lookup`, async (t) => {
    const { provider, resolve, binding, id, read } = await setup(t);
    const other = new RenewalSessionStore(await redisClient(t));
    other.origin = binding.origin;
    const { renewal } = await other.get(id);
    provider.expiresIn = lifetime;
    if (shortJwt) provider.claims.exp = Math.floor(Date.now() / 1000) + 1;
    t.mock.timers.tick(499);
    // MSAL records its rounded request time after the asynchronous account lookup.
    const lookup = TokenCache.prototype.getAccountByHomeId;
    t.mock.method(TokenCache.prototype, 'getAccountByHomeId', async function (...args) {
      const account = await lookup.apply(this, args);
      t.mock.timers.tick(lookupMs);
      return account;
    });
    const result = await resolve();
    // A waiter just behind the owner's clock must see the same usability decision.
    const waiting = await resolveCredential(
      binding,
      { ...provider.config, store: other.credentials, now: () => Date.now() - 10 },
      renewal,
    );
    assert.equal(waiting.kind, result.kind);
    assert.equal(provider.renewals, 1);
    if (lifetime === 1) {
      assert.equal(result.kind, 'ready');
      return;
    }
    assert.equal(result.kind, 'unavailable');
    assert.ok(!('bearer' in result));
    const stored = (await read()).renewal;
    assert.equal(stored.version, 2);
    assert.equal(stored.renewalLock, undefined);
    assert.equal(stored.credentials.expiresAtMs, 0);
    assert.equal(stored.credentials.renewAtMs, 0);
    // The rotated grant must still be usable after a deliberate retry.
    delete provider.claims.exp;
    provider.expiresIn = 3600;
    assert.equal((await resolve()).kind, 'ready');
    assert.equal(provider.renewals, 2);
  });
}
