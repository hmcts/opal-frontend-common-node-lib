import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { holdRenewal } from './fixtures.mjs';
import { authPath, cookiesFrom, server } from './server.mjs';

function rejected(response, status = 303) {
  assert.equal(response.status, status);
  assert.equal(response.headers.getSetCookie().length, 0);
}

async function retired(read) {
  const value = await read();
  assert.ok(value?.loginRetired === true && Object.keys(value).length === 1);
}

// Hold one real HTTP response after state validation and code exchange. Other logins can finish normally.
async function pauseCallback({ upstream, finishLogin }, attempt) {
  const checking = Promise.withResolvers();
  const held = Promise.withResolvers();
  upstream.checkUser = () => {
    delete upstream.checkUser;
    checking.resolve();
    return held.promise;
  };
  const response = finishLogin(attempt);
  await Promise.race([checking.promise, response.then(() => assert.fail('Callback skipped user validation'))]);
  return { response, release: held.resolve };
}

test('a late success for A cannot replace a different account signed in by B', async (t) => {
  const site = await server(t);
  const { beginLogin, finishLogin, read, readSession, calls } = site;
  const first = await pauseCallback(site, await beginLogin());
  const second = await finishLogin(await beginLogin());
  first.release(200);
  rejected(await first.response);
  assert.equal(second.status, 302);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].permissionsKey && calls[0].permissionsKey !== calls[1].permissionsKey);
  const { renewal } = await readSession(cookiesFrom(second));
  assert.ok(calls[1].headers.authorization === 'Bearer ' + renewal.credentials.accessToken);
  await retired(read);
});

test('a late failure for A leaves the pending B attempt and cookies intact', async (t) => {
  const site = await server(t);
  const first = await pauseCallback(site, await site.beginLogin());
  const second = await site.beginLogin();
  first.release(403);
  rejected(await first.response);
  assert.ok((await site.read()).loginAttempt?.state === second.state);
  assert.equal((await site.finishLogin(second)).status, 302);
});

async function pauseFailedRenewal(t, site, error) {
  t.mock.timers.tick(7_200_000);
  const gate = holdRenewal(site.provider);
  site.provider.response = () => Response.json({ error }, { status: 400 });
  const pending = site.request(authPath);
  await Promise.race([gate.started, pending.then(() => assert.fail('Silent renewal did not start'))]);
  return async () => {
    gate.release();
    rejected(await pending, 401);
  };
}

for (const [error, claimed] of [
  ['interaction_required', false],
  ['invalid_grant', true],
]) {
  test(error + ' revokes the old login but preserves the newer interactive attempt', async (t) => {
    const site = await server(t);
    const { redis, key, read, request, beginLogin, finishLogin } = site;
    const failRenewal = await pauseFailedRenewal(t, site, error);
    const attempt = await beginLogin();
    const live = await read();
    live.securityToken = { access_token: live.renewal.credentials.accessToken };
    live.extra = true;
    // Exercise both a shorter session retention and a shorter attempt lifetime.
    await redis.set(key, JSON.stringify(live), { EX: claimed ? 900 : 300 });
    const expires = Math.min(await redis.pExpireTime(key), live.loginAttempt.expiresAt);
    const held = claimed && (await pauseCallback(site, attempt));
    await failRenewal();
    const remaining = await read();
    assert.deepEqual(Object.keys(remaining ?? {}).sort(), ['cookie', 'loginAttempt']);
    assert.ok(remaining.loginAttempt.state === attempt.state);
    assert.equal(remaining.loginAttempt.expiresAt, live.loginAttempt.expiresAt);
    assert.equal(remaining.loginAttempt.claimed, claimed ? true : undefined);
    assert.equal(await redis.pExpireTime(key), expires);
    rejected(await request(authPath), 401);
    assert.equal(await redis.pExpireTime(key), expires);
    if (held) {
      rejected(await finishLogin(attempt));
      held.release(200);
    }
    const winner = await (held ? held.response : finishLogin(attempt));
    assert.equal(winner.status, 302);
    assert.equal((await request(authPath, { headers: { cookie: cookiesFrom(winner) } })).status, 200);
  });
}

for (const reason of ['expired', 'foreign']) {
  test('terminal renewal discards the ' + reason + ' attempt', async (t) => {
    const site = await server(t);
    const failRenewal = await pauseFailedRenewal(t, site, 'invalid_grant');
    const attempt = await site.beginLogin();
    const live = await site.read();
    if (reason === 'expired') live.loginAttempt.expiresAt = 1;
    if (reason === 'foreign') live.loginAttempt.origin += ':444';
    await site.redis.set(site.key, JSON.stringify(live), { KEEPTTL: true });
    await failRenewal();
    assert.ok(!(await site.read()));
    rejected(await site.finishLogin(attempt));
  });
}

test('explicit logout revokes a pending login left by terminal renewal failure', async (t) => {
  const site = await server(t);
  const failRenewal = await pauseFailedRenewal(t, site, 'invalid_grant');
  const attempt = await site.beginLogin();
  await failRenewal();
  assert.ok((await site.read())?.loginAttempt);
  assert.equal((await site.request('/end')).status, 302);
  assert.ok(!(await site.read()));
  rejected(await site.finishLogin(attempt));
});

// Pause the HTTP exchange without faking an MSAL result.
function holdExchange(t, pause) {
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/token')) await pause();
    return send(url, options);
  });
}

for (const change of ['logout', 'supersession', 'expiry']) {
  test(change + ' during the code exchange prevents user management', { timeout: 5000 }, async (t) => {
    const { beginLogin, finishLogin, request, provider, permissionsKey, redis, calls, read, store } = await server(t);
    const exchanging = Promise.withResolvers();
    const resume = Promise.withResolvers();
    holdExchange(t, () => {
      exchanging.resolve();
      return resume.promise;
    });
    // A successful login would repopulate the same permission entry that logout cleared.
    provider.claims.sub = permissionsKey.slice('USER_STATE_'.length);
    const first = finishLogin(await beginLogin());
    await exchanging.promise;
    let newer;
    if (change === 'logout') {
      await redis.set(permissionsKey, '{}', { EX: 120 });
      assert.equal((await request('/end')).status, 302);
      assert.ok(!(await read()));
    } else if (change === 'supersession') {
      newer = await beginLogin();
    } else {
      // Advance Redis time to the deadline without changing the nonce or stored deadline.
      const readLive = store.credentials.read.bind(store.credentials);
      t.mock.method(
        store.credentials,
        'read',
        async (...args) => {
          const live = await readLive(...args);
          return { ...live, now: live.session.loginAttempt.expiresAt };
        },
        { times: 1 },
      );
    }
    resume.resolve();
    rejected(await first);
    assert.equal(calls.length, 0);
    assert.equal(await redis.exists(permissionsKey), 0);
    if (newer) assert.equal((await finishLogin(newer)).status, 302);
  });
}

for (const phase of [
  'code exchange',
  'permission lookup',
  'claim check',
  'user validation',
  'replacement save',
  'retirement read',
]) {
  test('closing the callback during ' + phase + ' preserves the active tab', { timeout: 5000 }, async (t) => {
    const closed = Promise.withResolvers();
    const { app, request, beginLogin, upstream, store, redis, key, read, loginContext, calls } = await server(t, {
      beforeRoutes(req, res, next) {
        if (req.path === '/finish') res.once('close', closed.resolve);
        next();
      },
    });
    // The client cannot await an aborted response. Observe the mounted handler’s promise to await cleanup.
    const callback = app.router.stack.find(({ route }) => route?.path === '/finish').route.stack.at(-1);
    const handle = t.mock.method(callback, 'handle');
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const pause = () => {
      paused.resolve();
      return resume.promise;
    };
    const { cookie, state } = await beginLogin();
    if (phase === 'code exchange') holdExchange(t, pause);
    if (phase === 'permission lookup') {
      const get = redis.get.bind(redis);
      t.mock.method(redis, 'get', async (key) => {
        if (key.startsWith('USER_STATE_')) await pause();
        return get(key);
      });
    }
    if (phase === 'user validation') upstream.checkUser = pause;
    const create = store.createLogin.bind(store);
    let candidate;
    t.mock.method(store, 'createLogin', async (id, session) => {
      await create(id, session);
      candidate = 'sess:' + id;
      if (phase === 'replacement save') await pause();
    });
    if (phase === 'retirement read' || phase === 'claim check') {
      const readLive = store.credentials.read.bind(store.credentials);
      t.mock.method(store.credentials, 'read', async (...args) => {
        const snapshot = await readLive(...args);
        if (snapshot.key === key && snapshot.session?.loginAttempt?.claimed && (candidate || phase === 'claim check'))
          await pause();
        return snapshot;
      });
    }
    const controller = new AbortController();
    const response = request('/finish', {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ state, code: randomUUID() }),
      signal: controller.signal,
    });
    await paused.promise;
    controller.abort();
    await assert.rejects(response, { name: 'AbortError' });
    await closed.promise;
    resume.resolve(200);
    await handle.mock.calls[0].result;
    const beforeDispatch = ['code exchange', 'permission lookup', 'claim check'].includes(phase);
    if (beforeDispatch) assert.equal(calls.length, 0);
    if (beforeDispatch || phase === 'user validation') assert.ok(!candidate);
    else assert.equal(await redis.exists(candidate), 0);
    assert.ok((await read()).renewal?.loginContext === loginContext);
    assert.equal((await request(authPath)).status, 200);
  });
}

test('an attempt expiring during user validation can no longer replace the original session', async (t) => {
  const site = await server(t);
  const first = await pauseCallback(site, await site.beginLogin());
  const session = await site.read();
  session.loginAttempt = { ...session.loginAttempt, expiresAt: 1 };
  await site.redis.set(site.key, JSON.stringify(session), { KEEPTTL: true });
  first.release(200);
  rejected(await first.response);
  assert.ok((await site.read()).renewal.loginContext === site.loginContext);
});

test('logout during user validation revokes the attempt and prevents a replacement login', async (t) => {
  const site = await server(t);
  const first = await pauseCallback(site, await site.beginLogin());
  const logout = await site.request('/end');
  first.release(200);
  rejected(await first.response);
  assert.equal(logout.status, 302);
  assert.ok(!(await site.read()));
});

for (const [status, method] of [
  [404, 'POST'],
  [409, 'PUT'],
]) {
  test('logout during user validation prevents a subsequent ' + method, async (t) => {
    const site = await server(t);
    const first = await pauseCallback(site, await site.beginLogin());
    const logout = await site.request('/end');
    first.release(status);
    rejected(await first.response);
    assert.equal(logout.status, 302);
    assert.deepEqual(
      site.calls.map((call) => call.method),
      ['GET'],
    );
  });

  test('expiry during the claim reply prevents a follow-up ' + method, async (t) => {
    const site = await server(t);
    const first = await pauseCallback(site, await site.beginLogin());
    const read = site.store.credentials.read.bind(site.store.credentials);
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.method(
      site.store.credentials,
      'read',
      async (...args) => {
        const snapshot = await read(...args);
        // Redis sampled 400 ms of validity, but the reply took 500 ms to arrive.
        elapsed += 500;
        return { ...snapshot, now: snapshot.session.loginAttempt.expiresAt - 400 };
      },
      { times: 1 },
    );
    first.release(status);
    const response = await first.response;
    assert.deepEqual(
      site.calls.map((call) => call.method),
      ['GET'],
    );
    rejected(response);
    assert.ok((await site.read()).renewal.loginContext === site.loginContext);
  });

  test('a current login permits one follow-up ' + method, async (t) => {
    const site = await server(t);
    const first = await pauseCallback(site, await site.beginLogin());
    first.release(status);
    assert.equal((await first.response).status, 302);
    assert.deepEqual(
      site.calls.map((call) => call.method),
      ['GET', method],
    );
  });
}

test('a failed claim check prevents a follow-up user request', async (t) => {
  const site = await server(t);
  const first = await pauseCallback(site, await site.beginLogin());
  t.mock.method(site.store.credentials, 'read', () => Promise.reject(new Error('Unavailable')), { times: 1 });
  first.release(404);
  rejected(await first.response);
  assert.equal(site.calls.length, 1);
  assert.ok((await site.read()).renewal.loginContext === site.loginContext);
});

for (const logout of [false, true]) {
  test('retrying the login lookup after a dropped connection, logout=' + logout, async (t) => {
    const { upstream, calls, request, beginLogin, finishLogin, provider, permissionsKey, redis } = await server(t);
    provider.claims.sub = permissionsKey.slice('USER_STATE_'.length);
    const checking = Promise.withResolvers();
    const release = Promise.withResolvers();
    upstream.dropFirstLookup = () => {
      checking.resolve();
      return release.promise;
    };
    const response = finishLogin(await beginLogin());
    await Promise.race([checking.promise, response.then(() => assert.fail('Missing first lookup'))]);
    if (logout) assert.equal((await request('/end')).status, 302);
    release.resolve();
    if (logout) rejected(await response);
    else assert.equal((await response).status, 302);
    assert.equal(calls.length, logout ? 1 : 2);
    assert.equal(await redis.exists(permissionsKey), logout ? 0 : 1);
  });
}

for (const logout of [false, true]) {
  test('cached permissions require a current claim, logout=' + logout, async (t) => {
    const { provider, permissionsKey, redis, calls, store, beginLogin, finishLogin, request } = await server(t);
    provider.claims.sub = permissionsKey.slice('USER_STATE_'.length);
    await redis.set(permissionsKey, JSON.stringify({ cache_name: permissionsKey }), { EX: 120 });
    const create = t.mock.method(store, 'createLogin');
    let signedOut;
    const get = redis.get.bind(redis);
    t.mock.method(redis, 'get', async (key) => {
      const data = await get(key);
      if (logout && key === permissionsKey) signedOut = await request('/end');
      return data;
    });
    const response = await finishLogin(await beginLogin());
    if (logout) {
      assert.equal(signedOut?.status, 302);
      rejected(response);
    } else assert.equal(response.status, 302);
    assert.equal(calls.length, 0);
    assert.equal(create.mock.callCount(), logout ? 0 : 1);
  });
}

test('only one concurrent callback can rotate the SID and replay fails before code exchange', async (t) => {
  const site = await server(t);
  const { store, id, key, redis, loginContext, beginLogin, finishLogin, readSession, provider } = site;
  const attempt = await beginLogin();
  const destroy = t.mock.method(store, 'destroy');
  const create = t.mock.method(store, 'createLogin');
  const execute = redis.eval.bind(redis);
  let retirements = 0;
  let deletions = 0;
  t.mock.method(redis, 'eval', (script, args) => {
    if (args.keys[0] === key && args.arguments?.[2] === '{"loginRetired":true}') {
      assert.equal(args.arguments[3], '5');
      retirements++;
    }
    // In the credential store, an empty replacement and no TTL mean compare-and-delete.
    if (args.keys[0] === key && args.arguments?.[2] === '' && args.arguments[3] === '') deletions++;
    return execute(script, args);
  });
  let exchanges = 0;
  provider.alterTokens = () => exchanges++;
  const first = await pauseCallback(site, attempt);
  const replay = await finishLogin(attempt);
  first.release(200);
  const winner = await first.response;
  rejected(replay);
  assert.equal(winner.status, 302);
  await retired(site.read);
  assert.equal(retirements, 1);
  assert.equal(deletions, 0);
  assert.ok(!destroy.mock.calls.some(({ arguments: args }) => args[0] === id));
  assert.equal(create.mock.callCount(), 1);
  const ttl = await redis.pTTL(key);
  assert.ok(ttl > 0 && ttl <= 5000);
  const session = await readSession(cookiesFrom(winner));
  assert.equal(session.renewal.version, 1);
  assert.ok(session.renewal.loginContext && session.renewal.loginContext !== loginContext);
  assert.ok(session.renewal.loginContext !== attempt.state && !session.loginAttempt && !session.securityToken);
  rejected(await finishLogin(attempt), 503);
  // Accelerate the Redis expiry without waiting five seconds on every run.
  await redis.pExpire(key, 10);
  await wait(20);
  assert.equal(await redis.exists(key), 0);
  rejected(await finishLogin(attempt));
  assert.equal(exchanges, 1);
  assert.equal(site.calls.length, 1);
});

test('authorization sends only a fresh nonce for the ten-minute attempt in the initiating session', async (t) => {
  const { beginLogin, key, sid, loginContext, store } = await server(t);
  const first = await beginLogin();
  const before = await store.credentials.read(key);
  const second = await beginLogin();
  const {
    now,
    session: { loginAttempt },
  } = await store.credentials.read(key);
  assert.equal(second.response.status, 302);
  assert.ok(first.state && second.state && first.state !== second.state);
  assert.ok(second.cookie === sid && loginAttempt.state === second.state);
  assert.ok(!second.state.includes(loginContext) && !second.state.includes(store.origin));
  assert.equal(loginAttempt.origin, store.origin);
  assert.ok(loginAttempt.expiresAt >= before.now + 600_000 && loginAttempt.expiresAt <= now + 600_000);
  const params = new URL(second.response.headers.get('location')).searchParams;
  assert.equal(params.get('response_mode'), 'form_post');
  assert.ok(params.get('scope').split(' ').includes('user.read'));
});

test('invalid, missing, superseded, expired or foreign state never reaches MSAL or User Service', async (t) => {
  const { beginLogin, finishLogin, provider, calls, key, redis, read } = await server(t);
  const older = await beginLogin();
  const current = await beginLogin();
  let exchanges = 0;
  provider.alterTokens = () => exchanges++;
  rejected(await finishLogin(older));
  rejected(await finishLogin({ ...current, state: null }));
  rejected(await finishLogin({ ...current, state: randomUUID() }));
  rejected(await finishLogin({ ...current, cookie: '' }));
  const live = await read();
  for (const change of [{ origin: 'https://example.invalid:444' }, { expiresAt: 1 }]) {
    const changed = { ...live, loginAttempt: { ...live.loginAttempt, ...change } };
    await redis.set(key, JSON.stringify(changed), { KEEPTTL: true });
    rejected(await finishLogin(current));
  }
  assert.equal(exchanges, 0);
  assert.equal(calls.length, 0);
});

test('independent first visits have distinct sessions and neither nonce works with the other SID', async (t) => {
  const { beginLogin, finishLogin, readSession } = await server(t);
  const [a, b] = await Promise.all([beginLogin(''), beginLogin('')]);
  assert.ok(a.cookie && b.cookie && a.cookie !== b.cookie && a.state !== b.state);
  rejected(await finishLogin({ ...a, cookie: b.cookie }));
  // With no common browser identifier, each independent session can complete its own callback.
  for (const attempt of [b, a]) {
    const result = await finishLogin(attempt);
    assert.equal(result.status, 302);
    await retired(() => readSession(attempt.cookie));
    assert.equal((await readSession(cookiesFrom(result))).renewal.version, 1);
  }
});

test('a delayed login start cannot restore its snapshot over a newer attempt', async (t) => {
  const { beginLogin, finishLogin, read, store } = await server(t);
  const loaded = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = store.get.bind(store);
  t.mock.method(
    store,
    'get',
    (id, done) =>
      get(id, (...args) => {
        loaded.resolve();
        release.promise.then(() => done(...args));
      }),
    { times: 1 },
  );
  const first = beginLogin();
  await loaded.promise;
  const second = await beginLogin();
  release.resolve();
  rejected((await first).response);
  assert.ok((await read()).loginAttempt?.state === second.state);
  assert.equal((await finishLogin(second)).status, 302);
});

for (const legacy of [false, true]) {
  test('a stale session save cannot restore a superseded or consumed attempt, legacy=' + legacy, async (t) => {
    const { beginLogin, finishLogin, id, read, store } = await server(t, { legacy });
    const before = await store.get(id);
    const first = await beginLogin();
    const loaded = await store.get(id);
    const second = await beginLogin();
    for (const stale of [before, loaded]) {
      stale.extra = true;
      await store.set(id, stale);
      assert.ok((await read()).loginAttempt?.state === second.state);
    }
    rejected(await finishLogin(first));
    assert.equal((await finishLogin(second)).status, 302);
    await retired(read);
    loaded.extra = false;
    await store.set(id, loaded);
    await retired(read);
  });
}

for (const failure of ['rejected', 'stalled']) {
  test('no cookies or automatic resave when createLogin is ' + failure, { timeout: 5000 }, async (t) => {
    const { beginLogin, finishLogin, store, redis, read, loginContext } = await server(t);
    const attempt = await beginLogin();
    const save = t.mock.method(store, 'createLogin', async () => {
      if (failure === 'stalled') return new Promise(() => {});
      throw new Error('Write failed');
    });
    rejected(await finishLogin(attempt));
    assert.ok((await read()).renewal.loginContext === loginContext);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(await redis.exists('sess:' + save.mock.calls[0].arguments[0]), 0);
  });
}

test('a stalled save for A cannot publish its cookies after B signs in', async (t) => {
  const { beginLogin, finishLogin, store, readSession, redis, calls } = await server(t);
  const saved = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = store.createLogin.bind(store);
  t.mock.method(
    store,
    'createLogin',
    async (id, session) => {
      await create(id, session);
      saved.resolve(id);
      await release.promise;
    },
    { times: 1 },
  );
  const first = finishLogin(await beginLogin());
  const id = await Promise.race([saved.promise, first.then(() => assert.fail('Callback skipped createLogin'))]);
  const second = await finishLogin(await beginLogin());
  release.resolve();
  rejected(await first);
  assert.equal(second.status, 302);
  assert.equal(await redis.exists('sess:' + id), 0);
  const { renewal } = await readSession(cookiesFrom(second));
  assert.ok(calls[1].headers.authorization === 'Bearer ' + renewal.credentials.accessToken);
});

for (const path of ['/start', '/end']) {
  test(path + ' paused before its Redis read cannot supersede a published login', async (t) => {
    const { request, beginLogin, finishLogin, redis, read } = await server(t);
    const attempt = await beginLogin();
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const get = redis.get.bind(redis);
    t.mock.method(
      redis,
      'get',
      async (...args) => {
        started.resolve();
        await resume.promise;
        return get(...args);
      },
      { times: 1 },
    );
    const pending = request(path);
    await Promise.race([started.promise, pending.then(() => assert.fail('Missing session read'))]);
    const winner = await finishLogin(attempt);
    assert.equal(winner.status, 302);
    const cookie = cookiesFrom(winner);
    assert.equal((await request(authPath, { headers: { cookie } })).status, 200);
    resume.resolve();
    const lost = await pending;
    rejected(lost, 503);
    assert.equal(lost.headers.get('location'), null);
    await retired(read);
  });
}

test('a delayed Redis reply after consumption cannot open a second login on the old SID', async (t) => {
  const { redis, key, beginLogin, finishLogin, readSession, store, id } = await server(t);
  const attempt = await beginLogin();
  const stale = await store.get(id);
  const applied = Promise.withResolvers();
  const release = Promise.withResolvers();
  const execute = redis.eval.bind(redis);
  let held = false;
  t.mock.method(redis, 'eval', async (script, args) => {
    const result = await execute(script, args);
    if (!held && args.keys[0] === key && args.arguments && !args.arguments[2].includes('"loginAttempt"')) {
      held = true;
      applied.resolve();
      await release.promise;
    }
    return result;
  });
  const first = finishLogin(attempt);
  await Promise.race([applied.promise, first.then(() => assert.fail('No live attempt was consumed'))]);
  const second = await beginLogin();
  await store.set(id, stale);
  await store.touch(id, stale);
  const ttl = await redis.pTTL(key);
  release.resolve();
  const winner = await first;
  assert.equal(second.response.status, 503);
  assert.equal(second.response.headers.getSetCookie().length, 0);
  assert.ok(ttl > 0 && ttl <= 5000);
  assert.equal(winner.status, 302);
  assert.equal((await readSession(cookiesFrom(winner))).renewal.version, 1);
});

test('cancelling a current sign-in spends its state without exchanging a code', async (t) => {
  const { beginLogin, finishLogin, request, calls, provider } = await server(t);
  const attempt = await beginLogin();
  let exchanges = 0;
  provider.alterTokens = () => exchanges++;
  rejected(
    await request('/finish', {
      method: 'POST',
      body: new URLSearchParams({ error: 'access_denied', state: attempt.state }),
    }),
  );
  rejected(await finishLogin(attempt));
  assert.equal(exchanges, 0);
  assert.equal(calls.length, 0);
});

for (const sameSite of ['Strict', 'Lax']) {
  test(sameSite + ' accepts only a signed callback pointer when the SID is absent', async (t) => {
    const { request, beginLogin, calls, provider, redis, key, read } = await server(t);
    const original = await read();
    original.cookie.sameSite = sameSite;
    await redis.set(key, JSON.stringify(original), { KEEPTTL: true });
    const https = { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' };
    const start = await request('/start', { headers: https });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const pointer = cookiesFrom(start);
    assert.ok(pointer.startsWith('opal-login-sid-'));
    assert.ok((await read()).loginAttempt?.state === state);
    const finish = (cookie) =>
      request('/finish', {
        method: 'POST',
        headers: { ...https, cookie, 'sec-fetch-site': 'cross-site' },
        body: new URLSearchParams({ state, code: randomUUID() }),
      });
    let exchanges = 0;
    provider.alterTokens = () => exchanges++;
    const other = await beginLogin('');
    for (const invalid of [pointer + 'x', pointer + '; sid=invalid', pointer + '; ' + other.cookie]) {
      rejected(await finish(invalid));
    }
    assert.equal(exchanges, 0);
    assert.equal((await finish(pointer)).status, 302);
    await retired(read);
    rejected(await finish(pointer));
    assert.equal(exchanges, 1);
    assert.equal(calls.length, 1);
  });
}

test('a logout already in flight must not report success when the login callback won', async (t) => {
  const { request, store, beginLogin, finishLogin, read, readSession } = await server(t);
  const attempt = await beginLogin();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const revoke = store.revoke.bind(store);
  t.mock.method(
    store,
    'revoke',
    async (...args) => {
      started.resolve();
      await resume.promise;
      return revoke(...args);
    },
    { times: 1 },
  );
  const logout = request('/end');
  await Promise.race([started.promise, logout.then(() => assert.fail('Missing logout deletion'))]);
  const winner = await finishLogin(attempt);
  await retired(read);
  resume.resolve();
  const lost = await logout;
  assert.equal(lost.status, 503);
  assert.equal(lost.headers.getSetCookie().length, 0);
  assert.equal(lost.headers.get('location'), null);
  const cookie = cookiesFrom(winner);
  assert.ok((await readSession(cookie)).renewal);
  assert.equal((await request('/end', { headers: { cookie } })).status, 302);
  assert.ok(!(await readSession(cookie)));
  // A request arriving with an already-expired SID has no current local login.
  assert.equal((await request('/end', { headers: { cookie } })).status, 302);
});
