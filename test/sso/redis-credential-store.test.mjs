import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import expressSession from 'express-session';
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

// Exercise Express's choice between saving changed data and touching the TTL at response end.
async function expressSave(t, edit, maxAge = null) {
  const request = globalThis.fetch; // The provider fixture intercepts fetch after setup.
  const data = await setup(t);
  const { redis, binding, id, session, store } = data;
  await redis.del(binding.key);
  const app = express();
  app.use(
    expressSession({
      store,
      secret: randomUUID(),
      genid: () => id,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: { maxAge },
    }),
  );
  app.get('/start', async (req, res) => {
    req.session.renewal = session.renewal;
    req.session.first = 0;
    await store.createLogin(req.sessionID, req.session);
    res.end();
  });
  app.get('/edit', async (req, res) => {
    await edit(req.session, data);
    res.end();
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const start = await request(url + '/start');
  assert.equal(start.status, 200);
  const cookie = start.headers.get('set-cookie').split(';')[0];
  await redis.expire(binding.key, 5);
  const response = await request(url + '/edit', { headers: { cookie } });
  assert.equal(response.status, 200);
  await response.text();
  return data;
}

for (const [maxAge, expectedTtl] of [
  [null, 86400],
  [60000, 60],
]) {
  test('a modified Express session rolls Redis expiry for maxAge=' + maxAge, async (t) => {
    const { redis, binding, read } = await expressSave(
      t,
      (session) => {
        session.first = 1;
      },
      maxAge,
    );
    assert.equal((await read()).first, 1);
    const ttl = await redis.ttl(binding.key);
    assert.ok(ttl >= expectedTtl - 1 && ttl <= expectedTtl, 'Unexpected TTL in seconds ' + ttl);
  });
}

test('an explicit save can still expire a finite cookie when no other request has rolled it', async (t) => {
  const { store, id, redis, binding, session, seed } = await setup(t);
  session.cookie.originalMaxAge = 60_000;
  session.cookie.expires = new Date(Date.now() + 60_000);
  await seed();
  const loaded = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  loaded.cookie.maxAge = 0;
  await save(loaded);
  assert.equal(await redis.exists(binding.key), 0);
});

for (const operation of ['save', 'touch']) {
  for (const newerRoll of [false, true]) {
    test(`explicit expiry after a lost ${operation} reply with newer roll=${newerRoll}`, async (t) => {
      const { store, id, redis, binding, session, seed, read } = await setup(t);
      session.cookie.originalMaxAge = 60_000;
      session.cookie.expires = new Date(Date.now() + 20_000);
      await seed();
      await redis.expire(binding.key, 20);
      const load = async () => store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
      const loaded = await load();
      const execute = redis.eval.bind(redis);
      let writes = 0;
      t.mock.method(redis, 'eval', async (script, args) => {
        if (!args.arguments?.length) return execute(script, args);
        writes++;
        if (writes === 1) {
          await execute(script, args);
          throw new Error('Lost reply');
        }
        // Another request can extend the cookie between reading the rolled deadline and deleting it.
        if (newerRoll && writes === 2) {
          const other = await load();
          t.mock.timers.tick(1000);
          other.touch();
          await store.touch(id, other);
        }
        return execute(script, args);
      });

      loaded.touch();
      const roll =
        operation === 'save' ? assert.rejects(save(loaded), /Session store unavailable/) : store.touch(id, loaded);
      loaded.cookie.maxAge = 0;
      await Promise.all([roll, save(loaded)]);
      if (newerRoll) {
        assert.equal(Date.parse((await read()).cookie.expires), Date.now() + 60_000);
        assert.ok((await redis.ttl(binding.key)) >= 59);
      } else {
        assert.equal(await redis.exists(binding.key), 0);
      }
    });
  }
}

test('an expired cookie on save removes only the matching login', async (t) => {
  const { store, id, redis, binding } = await setup(t);
  const session = await store.get(id);
  session.cookie.expires = new Date(Date.now() - 1000);
  await store.set(id, session);
  assert.equal(await redis.exists(binding.key), 0);
});

function save(session) {
  return new Promise((resolve, reject) => session.save((error) => (error ? reject(error) : resolve())));
}

async function freshSession(t) {
  const id = randomUUID();
  const key = 'sess:' + id;
  const redis = await redisClient(t, key);
  const store = new RenewalSessionStore(redis);
  store.origin = 'https://example.invalid';
  const session = store.createSession({ sessionID: id, sessionStore: store }, { cookie: {}, selection: { page: 1 } });
  session.cookie.maxAge = 60_000;
  return { id, key, redis, store, session };
}

test('Express can regenerate a fresh anonymous session before the first save', async (t) => {
  const { store } = await freshSession(t);
  expressSession({ store, secret: randomUUID(), resave: false, saveUninitialized: false });
  const req = { sessionStore: store };
  store.generate(req);
  const initial = req.sessionID;
  await new Promise((resolve, reject) => req.session.regenerate((error) => (error ? reject(error) : resolve())));
  assert.ok(req.sessionID && req.sessionID !== initial);
  assert.equal(await store.get(initial), null);
});

for (const operation of ['destroy', 'regenerate']) {
  test(`Express ${operation} during the first save leaves the old SID absent`, async (t) => {
    const { store, id, session, redis, key } = await freshSession(t);
    expressSession({ store, secret: randomUUID(), resave: false, saveUninitialized: false });
    const saving = save(session);
    const removing = new Promise((resolve, reject) =>
      session[operation]((error) => (error ? reject(error) : resolve())),
    );
    await Promise.all([saving, removing]);
    assert.equal(await redis.exists(key), 0);
    if (operation === 'regenerate') assert.ok(session.req.sessionID && session.req.sessionID !== id);
  });
}

test('Express destroy is idempotent while logout still requires a live session', async (t) => {
  const { store, session, id } = await freshSession(t);
  await save(session);
  await store.destroy(id);
  await new Promise((resolve, reject) => session.destroy((error) => (error ? reject(error) : resolve())));
  assert.equal(await store.get(id), null);
  await assert.rejects(store.revoke(id));
});

test('an anonymous save and reload cannot make a new ID appear browser-loaded', async (t) => {
  const { store, id, session } = await freshSession(t);
  const req = session.req;
  await save(session);
  assert.equal(store.hasLoadedSession(session), false);
  await new Promise((resolve, reject) => session.reload((error) => (error ? reject(error) : resolve())));
  assert.equal(store.hasLoadedSession(req.session), false);
  assert.equal(await store.beginLogin(id, req.session, randomUUID()), true);
  const live = await store.get(id);
  assert.ok(live.loginAttempt && req.session.loginAttempt?.state === live.loginAttempt.state);
});

test('anonymous login waits for an in-flight first save and still requests a browser cookie', async (t) => {
  const { store, session, id } = await freshSession(t);
  const state = randomUUID();
  const [, publish] = await Promise.all([save(session), store.beginLogin(id, session, state)]);
  assert.equal(publish, true);
  const live = await store.get(id);
  assert.ok(live.loginAttempt?.state === state);
  assert.equal(live.selection.page, 1);
});

test('the first access-only save captures the fields and cookie that form its baseline', async (t) => {
  const { store, id, session } = await freshSession(t);
  const expires = session.cookie.expires.toISOString();
  const first = save(session);
  session.selection.page = 2;
  session.cookie.expires.setTime(Date.now() + 120_000);
  await first;
  session.selection.page = 1;
  session.cookie.expires = new Date(expires);
  await save(session);
  const saved = await store.get(id);
  assert.equal(saved.selection.page, 1);
  assert.equal(saved.cookie.expires, expires);
});

test('overlapping access-only saves insert once and cannot recreate a deleted session', async (t) => {
  const { store, id, session } = await freshSession(t);
  const first = save(session);
  session.selection.page = 2;
  const second = save(session);
  session.selection.page = 3;
  await Promise.all([first, second]);
  assert.equal((await store.get(id)).selection.page, 2);
  await store.destroy(id);
  await save(session);
  assert.equal(await store.get(id), null);
});

test('a touch queued during the first access-only save rolls the Redis lifetime', async (t) => {
  const { store, id, session, redis, key } = await freshSession(t);
  const first = save(session);
  session.cookie.maxAge = 120_000;
  await Promise.all([first, store.touch(id, session)]);
  assert.ok((await redis.ttl(key)) >= 119);
  assert.equal((await store.get(id)).cookie.expires, session.cookie.expires.toISOString());
});

test('a queued access-only save retries a failed initial read with its own fields', async (t) => {
  const { store, id, session, redis } = await freshSession(t);
  t.mock.method(redis, 'eval', () => Promise.reject(new Error('unavailable')), { times: 1 });
  const failed = assert.rejects(save(session), /Session store unavailable/);
  session.selection.page = 2;
  const retry = save(session);
  session.selection.page = 3;
  await Promise.all([failed, retry]);
  assert.equal((await store.get(id)).selection.page, 2);
});

function loseFirstWriteReply(t, redis) {
  const execute = redis.eval.bind(redis);
  let dropped = false;
  t.mock.method(redis, 'eval', async (script, args) => {
    const result = await execute(script, args);
    if (!dropped && args.arguments?.length && result === 1) {
      dropped = true;
      throw new Error('Lost reply');
    }
    return result;
  });
}

test('a queued save reconciles a lost initial insert reply and persists its own snapshot', async (t) => {
  const { store, id, session, redis } = await freshSession(t);
  loseFirstWriteReply(t, redis);
  const first = assert.rejects(save(session), /Session store unavailable/);
  session.selection.page = 2;
  session.cookie.maxAge = 120_000;
  const expires = session.cookie.expires.toISOString();
  const second = save(session);
  session.selection.page = 3;
  await Promise.all([first, second]);
  const saved = await store.get(id);
  assert.equal(saved.selection.page, 2);
  assert.equal(saved.cookie.expires, expires);
});

test('a login waiting for a lost initial insert reply uses the same anonymous SID', async (t) => {
  const { store, id, session, redis } = await freshSession(t);
  loseFirstWriteReply(t, redis);
  const state = randomUUID();
  const first = assert.rejects(save(session), /Session store unavailable/);
  const [, publish] = await Promise.all([first, store.beginLogin(id, session, state)]);
  assert.equal(publish, true);
  const live = await store.get(id);
  assert.ok(live.loginAttempt?.state === state);
  assert.equal(live.selection.page, 1);
});

test('a lost initial insert reply never authorises overwriting a different record', async (t) => {
  const { store, id, session, redis, key } = await freshSession(t);
  loseFirstWriteReply(t, redis);
  await assert.rejects(save(session), /Session store unavailable/);
  assert.equal((await store.get(id)).selection.page, 1);
  const replacement = JSON.stringify({ cookie: {}, selection: { page: 9 } });
  await redis.set(key, replacement, { KEEPTTL: true });
  session.selection.page = 2;
  await assert.rejects(save(session), /Session store unavailable/);
  await assert.rejects(store.beginLogin(id, session, randomUUID()));
  assert.equal(await redis.get(key), replacement);
});

test('a lost initial insert reply cannot recreate a subsequently destroyed SID', async (t) => {
  const { store, id, session, redis, key } = await freshSession(t);
  loseFirstWriteReply(t, redis);
  await assert.rejects(save(session), /Session store unavailable/);
  assert.equal(await redis.exists(key), 1);
  await store.destroy(id);
  await assert.rejects(save(session), /Session store unavailable/);
  await assert.rejects(store.beginLogin(id, session, randomUUID()));
  assert.equal(await redis.exists(key), 0);
});

test('a queued access-only insert retry includes the wait in its Redis deadline', async (t) => {
  const { session, redis, key } = await freshSession(t);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const execute = redis.eval.bind(redis);
  let reads = 0;
  t.mock.method(redis, 'eval', async (script, args) => {
    const result = await execute(script, args);
    if (!args.arguments?.length) {
      now += 1100;
      if (++reads === 1) throw new Error('unavailable');
    }
    return result;
  });
  await Promise.all([assert.rejects(save(session)), assert.rejects(save(session))]);
  assert.equal(reads, 2);
  assert.equal(await redis.exists(key), 0);
});

test('loaded session detection follows Express session creation and renewable login identity', async (t) => {
  const { store, id, session, seed } = await setup(t);
  const load = async () => store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  assert.equal(store.hasLoadedSession(session), false);
  assert.equal(store.hasLoadedSession(await load()), true);
  await seed({ cookie: {} });
  assert.equal(store.hasLoadedSession(await load()), true);
  assert.equal(store.hasLoadedSession({ cookie: {} }), false);
});

for (const operation of ['save', 'touch']) {
  test(`an ordinary ${operation} cannot extend an unauthenticated login attempt`, async (t) => {
    const { store, id, session, key, redis } = await freshSession(t);
    await store.beginLogin(id, session, randomUUID());
    const deadline = await redis.pExpireTime(key);
    const loaded = await store.get(id);
    const expires = loaded.cookie.expires;
    loaded.cookie.expires = new Date(Date.now() + 900_000);
    loaded.selection.page = 2;
    loaded.securityToken = { access_token: randomUUID() };
    if (operation === 'save') await store.set(id, loaded);
    else await store.touch(id, loaded);
    const live = await store.get(id);
    assert.equal(await redis.pExpireTime(key), deadline);
    assert.equal(live.cookie.expires, expires);
    assert.deepEqual(live.loginAttempt, session.loginAttempt);
    assert.equal(live.securityToken, undefined);
    assert.equal(live.selection.page, operation === 'save' ? 2 : 1);
  });
}

test('a finite rolling cookie stays usable for explicit saves beyond its original expiry', async (t) => {
  const { store, id, read } = await expressSave(
    t,
    (session) => {
      t.mock.timers.tick(30000);
      session.first = 1;
    },
    60000,
  );
  t.mock.timers.tick(40000);
  const next = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  next.second = 2;
  await save(next);
  assert.equal((await read())?.second, 2);
});

test('a stale explicit save cannot shorten a newer rolling expiry', async (t) => {
  let stale;
  const { read, redis, binding } = await expressSave(
    t,
    async (session, { store, id }) => {
      stale = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
      t.mock.timers.tick(30000);
      session.first = 1;
    },
    60000,
  );
  const newerDeadline = await redis.pExpireTime(binding.key);
  t.mock.timers.tick(40000);
  stale.second = 2;
  await save(stale);
  assert.equal((await read())?.second, 2);
  assert.equal(await redis.pExpireTime(binding.key), newerDeadline);
  delete stale.second;
  await save(stale);
  assert.equal((await read()).second, undefined);
});

test('a second Express save can restore the value from before the first save', async (t) => {
  const { read } = await expressSave(t, async (session) => {
    session.first = 1;
    await save(session);
    session.first = 0;
  });
  assert.equal((await read()).first, 0);
});

test('an Express touch after an explicit save rolls both the cookie and Redis expiry', async (t) => {
  let explicit;
  const { redis, binding, read } = await expressSave(
    t,
    (session) => {
      t.mock.timers.tick(55_000);
      session.first = 1;
      // No further edits. Express touches the session at response end while this save is pending.
      explicit = save(session);
    },
    60_000,
  );
  await explicit;
  const live = await read();
  assert.equal(live.first, 1);
  assert.ok((await redis.ttl(binding.key)) >= 59);
  assert.equal(Date.parse(live.cookie.expires), Date.now() + 60_000);
});

test('a touch rolls only the cookie deadline and keeps later saves usable', async (t) => {
  const { store, id, read, seed, session, redis, binding } = await setup(t);
  session.cookie.originalMaxAge = 60_000;
  session.cookie.expires = new Date(Date.now() + 60_000);
  await seed();
  const loaded = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  const stale = await store.get(id);
  loaded.unsaved = true;
  const concurrent = await read();
  concurrent.extra = 2;
  concurrent.renewal.version++;
  await seed(concurrent);

  t.mock.timers.tick(30_000);
  loaded.touch();
  await store.touch(id, loaded);
  const deadline = await redis.pExpireTime(binding.key);
  // Express reads the clock twice when rolling a cookie, so the original max age can drift by 1 ms.
  stale.cookie.originalMaxAge -= 1;
  await store.touch(id, stale);
  assert.equal(await redis.pExpireTime(binding.key), deadline);
  stale.edited = true;
  await store.set(id, stale);
  assert.equal(await redis.pExpireTime(binding.key), deadline);
  const live = await read();
  assert.equal(live.edited, true);
  assert.equal(live.unsaved, undefined);
  assert.equal(live.extra, 2);
  assert.equal(live.renewal.version, 2);
  t.mock.timers.tick(40_000);
  const next = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  next.first = 1;
  await save(next);
  assert.equal((await read())?.first, 1);
});

test('an overlapping Express response save restores the value from before an explicit save', async (t) => {
  let explicit;
  const { read } = await expressSave(t, (session) => {
    session.first = 1;
    explicit = save(session);
    session.first = 0;
  });
  await explicit;
  assert.equal((await read()).first, 0);
});

test('an overlapping save retries the captured fields after the preceding save fails', async (t) => {
  const { id, store, read, redis } = await setup(t);
  const session = await store.get(id);
  session.first = { value: 1 };
  t.mock.method(redis, 'eval', () => Promise.reject(new Error('unavailable')), { times: 1 });
  const failed = assert.rejects(store.set(id, session), { message: 'Session store unavailable' });
  const retry = store.set(id, session);
  session.first.value = 2;
  await Promise.all([failed, retry]);
  assert.equal((await read()).first.value, 1);
});

test('a queued save uses the remaining cookie lifetime when its turn arrives', async (t) => {
  const { id, store, redis, binding } = await setup(t);
  const session = await store.get(id);
  session.cookie.expires = new Date(Date.now() + 60_000);
  const first = store.set(id, session);
  const second = store.set(id, session);
  t.mock.timers.tick(1500);
  await Promise.all([first, second]);
  assert.equal(await redis.ttl(binding.key), 59);
});

test('a valid cookie expiring during a save cannot delete a queued Express roll', async (t) => {
  const { id, store, read, session, redis, binding, seed } = await setup(t);
  session.cookie.originalMaxAge = 60000;
  session.cookie.expires = new Date(Date.now() + 250);
  await seed();
  await redis.expire(binding.key, 1);
  const loaded = store.createSession({ sessionID: id, sessionStore: store }, await store.get(id));
  loaded.first = 1;
  const explicit = save(loaded);
  t.mock.timers.tick(100);
  loaded.first = 2;
  loaded.touch();
  const response = save(loaded);
  t.mock.timers.tick(200);
  await Promise.all([explicit, response]);
  assert.equal((await read())?.first, 2);
  assert.ok((await redis.ttl(binding.key)) >= 59);
});

test('a queued revert reconciles a lost Redis reply and preserves a concurrent field', async (t) => {
  const { id, store, redis, session, seed, read } = await setup(t);
  session.first = 0;
  session.extra = 0;
  await seed();
  const loaded = await store.get(id);
  const execute = redis.eval.bind(redis);
  let lost = false;
  t.mock.method(redis, 'eval', async (script, args) => {
    const result = await execute(script, args);
    if (args.arguments?.length && !lost) {
      lost = true;
      const committed = await read();
      committed.extra = 2;
      await seed(committed);
      throw new Error('Lost reply');
    }
    return result;
  });
  loaded.first = 1;
  loaded.added = true;
  const failed = assert.rejects(store.set(id, loaded), { message: 'Session store unavailable' });
  loaded.first = 0;
  delete loaded.added;
  const revert = store.set(id, loaded);
  await Promise.all([failed, revert]);
  const live = await read();
  assert.equal(live.first, 0);
  assert.equal(live.added, undefined);
  assert.equal(live.extra, 2);
});

test('a queued revert survives a lost Redis reply followed by a failed write', async (t) => {
  const { id, store, redis, session, seed, read } = await setup(t);
  session.first = 0;
  session.removed = true;
  session.other = 0;
  await seed();
  const loaded = await store.get(id);
  const execute = redis.eval.bind(redis);
  let writes = 0;
  t.mock.method(redis, 'eval', async (script, args) => {
    if (!args.arguments?.length) return execute(script, args);
    writes++;
    if (writes === 2) throw new Error('Write failed');
    const result = await execute(script, args);
    if (writes === 1) {
      const live = await read();
      live.other = 3;
      await seed(live);
      throw new Error('Lost reply');
    }
    return result;
  });

  loaded.first = 1;
  loaded.added = { enabled: true, optional: undefined };
  loaded.date = new Date(0);
  delete loaded.removed;
  const first = assert.rejects(store.set(id, loaded), { message: 'Session store unavailable' });
  loaded.first = 2;
  loaded.added = { enabled: false };
  loaded.date = new Date(1000);
  loaded.removed = false;
  const second = assert.rejects(store.set(id, loaded), { message: 'Session store unavailable' });
  loaded.first = 0;
  delete loaded.added;
  delete loaded.date;
  loaded.removed = true;
  await Promise.all([first, second, store.set(id, loaded)]);
  const live = await read();
  assert.equal(writes, 3);
  assert.equal(live.added, undefined);
  assert.equal(live.date, undefined);
  assert.equal(live.first, 0);
  assert.equal(live.removed, true);
  assert.equal(live.other, 3);
});

test('an overlapping save includes queue time in its Redis deadline', async (t) => {
  const { id, store, read, redis } = await setup(t);
  const session = await store.get(id);
  const commands = t.mock.method(redis, 'eval');
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  session.first = 1;
  const first = store.set(id, session);
  session.first = 2;
  const second = store.set(id, session);
  now += 2001;
  await Promise.all([assert.rejects(first), assert.rejects(second)]);
  assert.equal(commands.mock.callCount(), 1);
  assert.equal((await read()).first, undefined);
});

test('a second Express save keeps a concurrent change to a previously saved field', async (t) => {
  const { read } = await expressSave(t, async (session, { store, id }) => {
    session.first = 1;
    await save(session);
    const concurrent = await store.get(id);
    assert.equal(concurrent.first, 1);
    concurrent.first = 2;
    await store.set(id, concurrent);
    session.second = 3;
  });
  const live = await read();
  assert.equal(live.first, 2);
  assert.equal(live.second, 3);
});

test('a new login uses its inserted fields as the baseline for subsequent saves', async (t) => {
  const { id, store, session, redis, binding, read } = await setup(t);
  await redis.del(binding.key);
  session.first = 1;
  await store.createLogin(id, session);
  const other = await store.get(id);
  other.first = 2;
  await store.set(id, other);
  session.second = 3;
  await store.set(id, session);
  const live = await read();
  assert.equal(live.first, 2);
  assert.equal(live.second, 3);
});

test('a failed Express save leaves the change pending for a later save', async (t) => {
  const { id, store, read, redis } = await setup(t);
  const session = await store.get(id);
  session.first = 1;
  t.mock.method(
    redis,
    'eval',
    async () => {
      throw new Error('unavailable');
    },
    { times: 1 },
  );
  await assert.rejects(store.set(id, session));
  await store.set(id, session);
  assert.equal((await read()).first, 1);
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
        live.extra = [attempts, []];
        await other.set(binding.key, JSON.stringify(live), { expiration: { type: 'KEEPTTL' } });
      }
      return execute(script, args);
    });
    assert.equal((await resolve()).kind, conflicts === 3 ? 'unavailable' : 'ready');
    assert.equal(provider.renewals, 1);
    assert.equal(attempts, conflicts === 3 ? 3 : 2);
    assert.equal(await redis.pExpireTime(binding.key), expires);
    const live = await read();
    assert.deepEqual(live.extra, [conflicts, []]);
    assert.equal(live.renewal.version, conflicts === 3 ? 1 : 2);
  });
}

test('a stale Express save merges its changes and keeps live fields, cache, lock and retry state', async (t) => {
  const { read, seed, store, session, id } = await setup(t);
  session.untouched = 'old';
  session.removed = true;
  await seed();
  const req = { sessionID: id, sessionStore: store };
  const stale = store.createSession(req, await store.get(id));
  stale.local = true;
  delete stale.removed;
  const live = await read();
  live.extra = [];
  live.untouched = 'latest';
  live.cookie.sameSite = 'strict';
  live.renewal.version++;
  live.renewal.credentials.cache = randomUUID();
  live.renewal.renewalLock = { owner: randomUUID(), expiresAt: Date.now() + 1000 };
  live.renewal.retryAtMs = Date.now() + 5000;
  await seed(live);
  await store.set(id, stale);
  const saved = await read();
  assert.ok(JSON.stringify(live.renewal) === JSON.stringify(saved.renewal));
  assert.deepEqual(saved.extra, []);
  assert.equal(saved.local, true);
  assert.equal(saved.cookie.sameSite, 'strict');
  assert.equal(saved.untouched, 'latest');
  assert.equal(saved.removed, undefined);
});

test('a stale save and touch cannot recreate a deleted login or replace its successor', async (t) => {
  const { read, seed, store, id, session, redis, binding } = await setup(t);
  const stale = await store.get(id);
  stale.extra = true;
  await store.destroy(id);
  await store.set(id, stale);
  await store.touch(id, stale);
  assert.equal(await redis.exists(binding.key), 0);
  session.renewal.loginContext = randomUUID();
  await seed();
  const successorExpiry = await redis.pExpireTime(binding.key);
  await store.set(id, stale);
  await store.touch(id, stale);
  assert.equal((await read()).extra, undefined);
  assert.equal(await redis.pExpireTime(binding.key), successorExpiry);
});

test('a null-age touch retries a concurrent change and only extends the TTL', async (t) => {
  const { id, store, redis, binding, session } = await setup(t);
  const loaded = await store.get(id);
  // Preserve the exact stored bytes, including whitespace a whole-session rewrite would remove.
  const newer = JSON.stringify({ ...session, extra: true }, null, 2);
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

test('a fresh ID is required, with the store prefix and connect-redis TTL, even for null maxAge', async (t) => {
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

test('disabled or foreign origins cannot load renewable sessions and legacy saves still work', async (t) => {
  const { store, id, binding, redis } = await setup(t);
  for (const origin of [undefined, binding.origin + ':5200']) {
    store.origin = origin;
    assert.ok(!(await store.get(id)));
  }
  const legacy = randomUUID();
  await store.set(legacy, { cookie: {}, example: true });
  assert.equal((await store.get(legacy)).example, true);
  await store.destroy(legacy);
  assert.equal(await redis.exists(binding.key), 1);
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

test('a finite initial cookie sets the lifetime and a failed insertion is never retried as a normal save', async (t) => {
  const { id, store, redis, binding, session } = await setup(t);
  await redis.del(binding.key);
  session.cookie.expires = new Date(Date.now() - 1000);
  await assert.rejects(store.createLogin(id, session));
  await store.set(id, session);
  assert.equal(await redis.exists(binding.key), 0);
  session.cookie.expires = new Date(Date.now() + 60000);
  await store.createLogin(id, session);
  assert.ok([59, 60].includes(await redis.ttl(binding.key)));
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
