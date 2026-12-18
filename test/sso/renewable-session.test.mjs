import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookieParser from 'cookie-parser';
import RedisService from '../../dist/services/redis-service.js';
import { authPath, cookiesFrom, digest, server, statePath } from './server.mjs';
import { holdRenewal } from './fixtures.mjs';

const noCookies = (response) => assert.equal(response.headers.getSetCookie().length, 0);

test('the first Save uses the rotated SID and CSRF without a page reload, including after two hours', async (t) => {
  const { beginLogin, finishLogin, request, save, calls, provider, cookie } = await server(t);
  const result = await finishLogin(await beginLogin(''));
  assert.equal(result.status, 302);
  const fresh = cookiesFrom(result);
  assert.ok(fresh.includes('sid=') && fresh.includes('csrf='));
  const auth = await request(authPath, { headers: { cookie: fresh } });
  const context = auth.headers.get('x-opal-login');
  assert.ok(context);
  noCookies(auth);
  const body = Buffer.from('{"value":"preserve these edits"}');
  const headers = { cookie: fresh, 'x-opal-login': context };
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  const stale = cookie.split('; ').find((part) => part.startsWith('csrf='));
  const wrong = fresh.replace(/csrf=[^;]+/, stale);
  const refused = await save(body, { ...headers, cookie: wrong });
  assert.equal(refused.status, 403);
  noCookies(refused);
  assert.equal(provider.renewals, 0);
  const response = await save(body, headers);
  assert.equal(response.status, 200);
  noCookies(response);
  assert.equal(provider.renewals, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['x-new-login'], 'true');
  assert.deepEqual(calls[1].body, body);
});

test('a delayed protected response cannot roll cookies over a later login', async (t) => {
  const { request, provider, beginLogin, finishLogin } = await server(t);
  t.mock.timers.tick(7200000);
  const hold = holdRenewal(provider);
  const pending = request(authPath);
  await hold.started;
  const result = await finishLogin(await beginLogin());
  hold.release();
  assert.equal(result.status, 302);
  const late = await pending;
  assert.equal(late.status, 401);
  noCookies(late);
});

test('protected reads, expiry, anonymous requests and failed writes do not issue cookies', async (t) => {
  const { request } = await server(t);
  for (const path of [authPath, statePath, '/expiry', '/direct', '/fines/data']) {
    noCookies(await request(path));
  }
  noCookies(await request('/health', { headers: { cookie: '' } }));
  for (const [path, method] of [
    ['/finish', 'PUT'],
    ['/sso/login-callback', 'POST'],
    ['/finish/sub', 'POST'],
  ]) {
    const res = await request(path, { method, headers: { cookie: '' } });
    assert.equal(res.status, 401);
    noCookies(res);
  }
});

for (const legacy of [false, true]) {
  test('local logout retires just this session and permissions before Entra, legacy=' + legacy, async (t) => {
    const { request, redis, read, permissionsKey, provider } = await server(t, { legacy });
    await redis.set(permissionsKey, '{}', { EX: 120 });
    const result = await request('/end');
    assert.equal(result.status, 302);
    const destination = new URL(result.headers.get('location'));
    assert.ok(destination.pathname.endsWith('/oauth2/v2.0/logout'));
    assert.equal(
      destination.searchParams.get('post_logout_redirect_uri'),
      new URL(provider.redirectUri).origin + '/signed-out',
    );
    noCookies(result);
    assert.ok(!(await read()));
    assert.equal(await redis.exists(permissionsKey), 0);
    assert.equal((await request(authPath)).status, 401);
  });
}

for (const earlyParser of [false, true]) {
  test('logout revokes an unreadable MSAL cache and pending sign-in, early parser=' + earlyParser, async (t) => {
    const { request, redis, read, key, beginLogin, finishLogin } = await server(t, {
      earlyParser: earlyParser && cookieParser(crypto.randomUUID()),
      sameSite: 'none',
    });
    const pending = await beginLogin();
    const session = await read();
    assert.ok(session.loginAttempt);
    session.renewal.credentials.cache = '{';
    await redis.set(key, JSON.stringify(session), { KEEPTTL: true });

    const response = await request('/end');
    assert.equal(response.status, 302);
    assert.ok(new URL(response.headers.get('location')).pathname.endsWith('/oauth2/v2.0/logout'));
    noCookies(response);
    assert.equal(await redis.exists(key), 0);
    assert.equal((await finishLogin(pending)).status, 303);
    assert.equal((await request('/end')).status, 302);
    assert.equal(await redis.exists(key), 0);
  });
}

test('logout cannot revoke an unreadable cache using an unsigned session ID', async (t) => {
  const { request, redis, read, key, id } = await server(t, { sameSite: 'none' });
  const session = await read();
  session.renewal.credentials.cache = '{';
  await redis.set(key, JSON.stringify(session), { KEEPTTL: true });
  await request('/end', { headers: { cookie: 'sid=' + id } });
  assert.ok((await redis.get(key)) === JSON.stringify(session));
});

test('logout of an unreadable cache stays retryable if Redis cannot confirm the record', async (t) => {
  const { request, redis, read, key, store } = await server(t, { sameSite: 'none' });
  const session = await read();
  session.renewal.credentials.cache = '{';
  await redis.set(key, JSON.stringify(session), { KEEPTTL: true });
  t.mock.method(store.credentials, 'read', async () => Promise.reject(new Error('Redis unavailable')), { times: 1 });
  const response = await request('/end');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('location'), null);
  noCookies(response);
  assert.equal(await redis.exists(key), 1);
  assert.equal((await request('/end')).status, 302);
  assert.equal(await redis.exists(key), 0);
});

test('a late logout return does not destroy the new login or remove its permission cache', async (t) => {
  const { request, redis, read, permissionsKey, loginContext } = await server(t);
  await redis.set(permissionsKey, '{}', { EX: 120 });
  const result = await request('/signed-out');
  assert.equal(result.status, 302);
  assert.equal(new URL(result.headers.get('location'), 'https://example.invalid').pathname, '/');
  noCookies(result);
  assert.ok((await read()).renewal.loginContext === loginContext);
  assert.equal(await redis.exists(permissionsKey), 1);
});

for (const failure of ['rejected', 'stalled']) {
  test('a ' + failure + ' session deletion keeps logout retryable', { timeout: 5000 }, async (t) => {
    const { request, redis, store, read, permissionsKey } = await server(t);
    await redis.set(permissionsKey, '{}', { EX: 120 });
    t.mock.method(
      store,
      'revoke',
      async () => {
        if (failure === 'stalled') return new Promise(() => {});
        throw new Error('Session deletion failed');
      },
      { times: 1 },
    );
    const failed = await request('/end');
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('location'), null);
    noCookies(failed);
    assert.ok(await read());
    assert.equal(await redis.exists(permissionsKey), 1);
    assert.equal((await request('/end')).status, 302);
    assert.ok(!(await read()));
  });

  test('a ' + failure + ' permission cleanup does not block logout', { timeout: 5000 }, async (t) => {
    const { request, read } = await server(t);
    const cleanup = t.mock.method(
      RedisService.prototype,
      'deleteCachedJsonObject',
      async () => {
        if (failure === 'stalled') return new Promise(() => {});
        throw new Error('Permission deletion failed');
      },
      { times: 1 },
    );
    const result = await request('/end');
    assert.equal(result.status, 302);
    noCookies(result);
    assert.equal(cleanup.mock.callCount(), 1);
    assert.ok(!(await read()));
  });
}

test('external Strict logout resumes same-site before revoking the real SID', async (t) => {
  const { request, read } = await server(t);
  const cross = await request('/end', { headers: { 'sec-fetch-site': 'cross-site', cookie: '' } });
  assert.equal(cross.status, 200);
  noCookies(cross);
  assert.ok((await cross.text()).includes('http-equiv="refresh"'));
  assert.ok(await read());
  const resumed = await request('/end?continue', { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(resumed.status, 302);
  assert.ok(!(await read()));
});

test('ordinary legacy saves can update a fresh session more than once', async (t) => {
  const { store, redis } = await server(t);
  const id = crypto.randomUUID();
  const data = { cookie: {}, page: 1 };
  try {
    await store.set(id, data);
    data.page = 2;
    await store.set(id, data);
    assert.equal((await store.get(id)).page, 2);
  } finally {
    await redis.del('sess:' + id);
  }
});

test('an existing cookie parser cannot prevent local logout', async (t) => {
  const { request, read } = await server(t, { earlyParser: true, sameSite: 'none' });
  assert.equal((await request(authPath)).status, 200);
  assert.equal((await request('/end')).status, 302);
  assert.ok(!(await read()));
  assert.equal((await request(authPath)).status, 401);
});

test('an empty prefix uses the Express default for login and logout', async (t) => {
  const { beginLogin, finishLogin, request, readSession } = await server(t, { prefix: '', sameSite: 'none' });
  const start = await beginLogin('');
  assert.ok(start.cookie.startsWith('connect.sid='));
  const finish = await finishLogin(start);
  assert.equal(finish.status, 302);
  const cookie = cookiesFrom(finish);
  assert.ok((await readSession(cookie)).renewal);
  assert.equal((await request('/end', { headers: { cookie } })).status, 302);
  assert.ok(!(await readSession(cookie)));
});

for (const sameSite of ['strict', 'lax', false]) {
  test('a late start cannot invalidate the active callback with sameSite=' + sameSite, async (t) => {
    const { request, read, key, redis, calls } = await server(t, { sameSite });
    const hold = pauseRedisReply(t, redis, key, (args) => args?.[2]?.includes('"loginAttempt"'));
    const headers = { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' };
    const a = request('/start', { headers });
    await hold.wait(a);
    const originalState = (await read()).loginAttempt.state;
    const b = await request('/start', { headers });
    hold.release();
    const late = await a;
    const state = new URL(b.headers.get('location')).searchParams.get('state');
    assert.ok(state && state === (await read()).loginAttempt.state);
    assert.equal(late.status, 303);
    noCookies(late);
    const cookie = cookiesFrom(b);
    assert.ok(cookie.startsWith('opal-login-sid-'));
    const finish = (nonce) =>
      request('/finish', {
        method: 'POST',
        headers: { ...headers, cookie, 'sec-fetch-site': 'cross-site' },
        body: new URLSearchParams({ state: nonce, code: crypto.randomUUID() }),
      });
    const superseded = await finish(originalState);
    assert.equal(superseded.status, 303);
    noCookies(superseded);
    assert.equal((await finish(state)).status, 302);
    assert.equal(calls.length, 1);
  });
}

test('an unreadable same-origin MSAL cache permits a fresh sign-in and Save in the same browser', async (t) => {
  const { redis, key, read, request, save, beginLogin, finishLogin, calls, loginContext } = await server(t, {
    sameSite: 'none',
  });
  const broken = await read();
  broken.renewal.credentials.cache = '{';
  await redis.set(key, JSON.stringify(broken), { KEEPTTL: true });
  const body = Buffer.from('{}');
  const refused = await save(body);
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get('x-opal-session'), 'sign-in');
  noCookies(refused);
  assert.equal(calls.length, 0);

  const start = await beginLogin();
  assert.equal(start.response.status, 302);
  const marker = await read();
  assert.ok(marker?.loginRetired && Object.keys(marker).length === 1);
  const ttl = await redis.pTTL(key);
  assert.ok(ttl > 0 && ttl <= 5000);
  const callback = await finishLogin(start);
  assert.equal(callback.status, 302);
  const cookie = cookiesFrom(callback);
  const auth = await request(authPath, { headers: { cookie } });
  const context = auth.headers.get('x-opal-login');
  assert.ok(context && context !== loginContext);
  assert.equal((await save(body, { cookie, 'x-opal-login': context })).status, 200);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'PUT'],
  );
});

for (const conflict of [
  'foreign login',
  'foreign attempt',
  'login repaired before retirement',
  'login repaired during retirement',
]) {
  const check = async (t, path) => {
    const { redis, key, read, store, request } = await server(t, { sameSite: 'none' });
    const session = await read();
    const valid = JSON.stringify(session);
    session.renewal.credentials.cache = '{';
    if (conflict === 'foreign login') session.renewal.origin += ':8443';
    if (conflict === 'foreign attempt') {
      session.loginAttempt = {
        origin: session.renewal.origin + ':8443',
        state: crypto.randomUUID(),
        expiresAt: Date.now() + 600000,
      };
    }
    const broken = JSON.stringify(session);
    await redis.set(key, broken, { KEEPTTL: true });
    const repair = conflict.startsWith('login repaired');
    if (repair) {
      const readLive = store.credentials.read.bind(store.credentials);
      t.mock.method(
        store.credentials,
        'read',
        async (...args) => {
          const before = conflict === 'login repaired before retirement';
          if (before) await redis.set(key, valid, { KEEPTTL: true });
          const snapshot = await readLive(...args);
          if (!before) await redis.set(key, valid, { KEEPTTL: true });
          return snapshot;
        },
        { times: 1 },
      );
    }
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('location'), null);
    noCookies(response);
    assert.ok((await redis.get(key)) === (repair ? valid : broken));
  };
  test('unreadable cache recovery preserves a ' + conflict, (t) => check(t, '/start'));
  test('logout of an unreadable cache preserves a ' + conflict, (t) => check(t, '/end'));
}

for (const delay of ['initial read', 'missing reply']) {
  test('a delayed ' + delay + ' across logout cannot issue a new SID over a later login', async (t) => {
    const { request, redis, key, beginLogin, finishLogin, read } = await server(t, { sameSite: 'none' });
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const logout = async () => assert.equal((await request('/end')).status, 302);
    if (delay === 'missing reply') await logout();
    const get = redis.get.bind(redis);
    t.mock.method(
      redis,
      'get',
      async (name) => {
        const missing = delay === 'missing reply';
        if (missing) assert.ok(!(await get(name)));
        paused.resolve();
        await resume.promise;
        return missing ? null : get(name);
      },
      { times: 1 },
    );
    const pending = request('/start');
    await Promise.race([paused.promise, pending.then(() => assert.fail('Expected a session read'))]);
    if (delay === 'initial read') await logout();
    const winner = await finishLogin(await beginLogin());
    resume.resolve();
    const stale = await pending;
    assert.equal(winner.status, 302);
    const cookie = mergeCookies(cookiesFrom(winner), cookiesFrom(stale));
    assert.equal((await request(authPath, { headers: { cookie } })).status, 200);
    noCookies(stale);
    assert.equal(stale.status, 503);
    assert.deepEqual(await read(), { loginRetired: true });
    const ttl = await redis.pTTL(key);
    assert.ok(ttl > 0 && ttl <= 5000);
  });
}

for (const phase of ['before login', 'after save']) {
  test('a missing SID cannot be replaced after the retirement window ' + phase, async (t) => {
    let elapsed = 0;
    const { store, request } = await server(t, {
      sameSite: 'lax',
      beforeRoutes(req, _res, next) {
        if (req.path === '/start' && phase === 'before login') elapsed += 5001;
        next();
      },
    });
    const now = performance.now.bind(performance);
    t.mock.method(performance, 'now', () => now() + elapsed);
    const start = store.beginLogin.bind(store);
    t.mock.method(store, 'beginLogin', async (...args) => {
      const publish = await start(...args);
      if (phase === 'after save') elapsed += 5001;
      return publish;
    });
    assert.equal((await request('/end')).status, 302);
    const stale = await request('/start', { headers: { 'x-forwarded-proto': 'https' } });
    noCookies(stale);
    assert.equal(stale.status, 503);
  });
}

for (const path of ['/start', '/end']) {
  test('HEAD ' + path + ' leaves the current session and login attempt intact', async (t) => {
    const { request, beginLogin, finishLogin, read, loginContext, store } = await server(t);
    const current = await beginLogin();
    const touch = t.mock.method(store, 'touch');
    const response = await request(path, { method: 'HEAD' });
    const live = await read();
    assert.ok(live?.renewal?.loginContext === loginContext && live.loginAttempt?.state === current.state);
    noCookies(response);
    assert.equal(response.status, 204);
    assert.equal(touch.mock.callCount(), 0);
    assert.equal(response.headers.get('location'), null);
    assert.equal((await finishLogin(current)).status, 302);
  });
}

for (const anonymous of [false, true]) {
  test(
    'a signed parser with a different key on each pod cannot change the callback signature, anonymous=' + anonymous,
    async (t) => {
      // The host cookie key changes on every request. Session storage still shares its configured key.
      const { request, cookie, calls } = await server(t, {
        earlyParser: (req, res, next) => cookieParser(crypto.randomUUID())(req, res, next),
        sameSite: 'lax',
      });
      const headers = { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' };
      const start = await request('/start', { headers: { ...headers, cookie: anonymous ? '' : cookie } });
      const state = new URL(start.headers.get('location')).searchParams.get('state');
      const pointer = cookiesFrom(start)
        .split('; ')
        .find((pair) => pair.startsWith('opal-login-'));
      assert.ok(pointer);
      const finish = (value) =>
        request('/finish', {
          method: 'POST',
          headers: { ...headers, 'sec-fetch-site': 'cross-site', cookie: value },
          body: new URLSearchParams({ state, code: crypto.randomUUID() }),
        });
      assert.equal((await finish(pointer + 'x')).status, 303);
      assert.equal((await finish(pointer)).status, 302);
      assert.equal(calls.length, 1);
    },
  );
}

const twoHours = 7200000;

// Model browser delivery order for responses setting cookies on the same host and path.
function mergeCookies(...sets) {
  const jar = new Map();
  for (const pair of sets.flatMap((cookies) => cookies.split('; '))) {
    if (pair) jar.set(pair.split('=')[0], pair);
  }
  return [...jar.values()].join('; ');
}

function pauseRedisReply(t, redis, key, match) {
  const applied = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = redis.eval.bind(redis);
  let held = false;
  t.mock.method(redis, 'eval', async (script, args) => {
    const result = await run(script, args);
    if (!held && args.keys[0] === key && match(args.arguments)) {
      held = true;
      applied.resolve();
      await release.promise;
    }
    return result;
  });
  return {
    wait: (request) => Promise.race([applied.promise, request.then(() => assert.fail('Expected a Redis operation'))]),
    release: release.resolve,
  };
}

for (const recoverAgain of [false, true]) {
  test(
    'delayed CSRF recovery cannot break the first Save after another login, recovered=' + recoverAgain,
    async (t) => {
      const { request, beginLogin, finishLogin, save, redis, key, sid, calls } = await server(t, {
        sameSite: 'none',
        maxAge: twoHours,
      });
      const auth = (cookie) => request(authPath, { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
      const hold = pauseRedisReply(t, redis, key, (args) => !args?.length);
      const pending = auth(sid);
      await hold.wait(pending);
      const finish = await finishLogin(await beginLogin());
      assert.equal(finish.status, 302);
      const fresh = cookiesFrom(finish);
      const newSid = fresh.split('; ').find((part) => part.startsWith('sid='));
      const current = await auth(recoverAgain ? newSid : fresh);
      assert.equal(current.status, 200);
      hold.release();
      const older = await pending;
      const cookie = mergeCookies(recoverAgain ? newSid : fresh, cookiesFrom(current), cookiesFrom(older));
      const headers = { cookie, 'x-opal-login': current.headers.get('x-opal-login') };
      assert.equal((await save(Buffer.from('{}'), headers)).status, 200);
      assert.equal(calls.filter((call) => call.method === 'PUT').length, 1);
      // Recovery for a different session must never be accepted on its own.
      const wrong = mergeCookies(newSid, cookiesFrom(older));
      assert.equal((await save(Buffer.from('{}'), { ...headers, cookie: wrong })).status, 403);
    },
  );
}

function saveBeforeRoutes(req, _res, next) {
  if (!['/start', '/end'].includes(req.path)) return next();
  if (!req.get('x-empty')) req.session.seen = true;
  req.session.save(next);
}

for (const path of ['/start', '/end']) {
  test('saving an anonymous session before Strict external entry cannot replace the real SID on ' + path, async (t) => {
    const { request, read } = await server(t, { sameSite: 'strict', beforeRoutes: saveBeforeRoutes });
    const cross = await request(path, { headers: { cookie: '', 'sec-fetch-site': 'cross-site' } });
    assert.equal(cross.status, 200);
    noCookies(cross);
    assert.ok((await cross.text()).includes('?continue'));
    const resumed = await request(path + '?continue', { headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(resumed.status, 302);
    if (path === '/start') assert.ok((await read()).loginAttempt);
    else assert.equal((await request(authPath)).status, 401);
  });
}

for (const empty of [true, false]) {
  test('a pre-saved anonymous SameSite=None login issues its first SID, empty=' + empty, async (t) => {
    const { request, finishLogin, readSession } = await server(t, { sameSite: 'none', beforeRoutes: saveBeforeRoutes });
    const start = await request('/start', { headers: { cookie: '', ...(empty && { 'x-empty': 'true' }) } });
    assert.equal(start.status, 302);
    const cookie = cookiesFrom(start);
    assert.ok(cookie.startsWith('sid='));
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    assert.ok(state && (await readSession(cookie)).loginAttempt.state === state);
    assert.equal((await finishLogin({ state, cookie })).status, 302);
  });
}

for (const sameSite of ['strict', 'lax', false]) {
  test('a late start across logout cannot overwrite a newer callback, sameSite=' + sameSite, async (t) => {
    const { request, redis, key, readSession, calls } = await server(t, { sameSite });
    const headers = { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' };
    const hold = pauseRedisReply(t, redis, key, (args) => args?.[2]?.includes('"loginAttempt"'));
    const first = request('/start', { headers });
    await hold.wait(first);
    assert.equal((await request('/end', { headers })).status, 302);
    const second = await request('/start', { headers });
    const state = new URL(second.headers.get('location')).searchParams.get('state');
    assert.ok(state && (await readSession(cookiesFrom(second))).loginAttempt.state === state);
    hold.release();
    const old = await first;
    assert.equal(old.status, 303);
    noCookies(old);
    const cookie = mergeCookies(cookiesFrom(second), cookiesFrom(old))
      .split('; ')
      .filter((pair) => pair.startsWith('opal-login-'))
      .join('; ');
    const finish = await request('/finish', {
      method: 'POST',
      headers: { ...headers, 'sec-fetch-site': 'cross-site', cookie },
      body: new URLSearchParams({ state, code: crypto.randomUUID() }),
    });
    assert.equal(finish.status, 302);
    assert.equal(calls.length, 1);
  });
}

test('a callback selects its own signed cookie even when an older response arrives last', async (t) => {
  const { request, calls } = await server(t, { sameSite: 'lax' });
  const headers = { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' };
  const first = await request('/start', { headers });
  assert.equal((await request('/end', { headers })).status, 302);
  const second = await request('/start', { headers });
  const state = new URL(second.headers.get('location')).searchParams.get('state');
  const old = cookiesFrom(first);
  const pointer = cookiesFrom(second)
    .split('; ')
    .find((pair) => pair.startsWith('opal-login-'));
  assert.ok(old.startsWith('opal-login-') && pointer);
  const finish = (cookie) =>
    request('/finish', {
      method: 'POST',
      headers: { ...headers, 'sec-fetch-site': 'cross-site', cookie },
      body: new URLSearchParams({ state, code: crypto.randomUUID() }),
    });
  // Neither a renamed signed pointer nor a valid pointer from the wrong attempt suffices.
  const renamed = pointer.split('=')[0] + old.slice(old.indexOf('='));
  assert.equal((await finish(renamed)).status, 303);
  assert.equal((await finish(old)).status, 303);
  assert.equal(calls.length, 0);
  const result = await finish(mergeCookies(pointer, old));
  assert.equal(result.status, 302);
  assert.equal(calls.length, 1);
  const cleared = result.headers.getSetCookie().filter((field) => field.startsWith('opal-login-'));
  assert.ok(cleared.length === 1 && cleared[0].startsWith(pointer.split('=')[0] + '=;'));
});

test('an earlier parser keeps unrelated JSON cookies intact', async (t) => {
  let preferences;
  const { request, cookie } = await server(t, {
    earlyParser: true,
    beforeRoutes(req, _res, next) {
      preferences = req.cookies.preferences;
      next();
    },
  });
  const value = { contrast: true };
  const json = encodeURIComponent('j:' + JSON.stringify(value));
  const result = await request(authPath, { headers: { cookie: cookie + '; preferences=' + json } });
  assert.equal(result.status, 200);
  assert.deepEqual(preferences, value);
});

test('same-origin authentication repairs a CSRF cookie left over from another SID', async (t) => {
  const { cookie, request, beginLogin, finishLogin, save } = await server(t);
  const fresh = cookiesFrom(await finishLogin(await beginLogin()));
  const sid = fresh.split('; ').find((part) => part.startsWith('sid='));
  const stale = cookie.split('; ').find((part) => part.startsWith('csrf='));
  const headers = { cookie: sid + '; ' + stale, 'sec-fetch-site': 'same-origin' };
  const body = Buffer.from('{}');
  assert.equal((await save(body, headers)).status, 403);
  const auth = await request(authPath, { headers });
  assert.equal(auth.status, 200);
  const recovered = cookiesFrom(auth);
  assert.ok(recovered.startsWith('csrf-') && !recovered.includes('sid='));
  headers.cookie = mergeCookies(headers.cookie, recovered);
  noCookies(await request(authPath, { headers }));
  assert.equal((await save(body, { ...headers, 'x-opal-login': auth.headers.get('x-opal-login') })).status, 200);
});

for (const change of ['logout', 'backoff', 'replaced legacy token']) {
  test('CSRF recovery uses the live authentication result after ' + change, async (t) => {
    const { request, redis, key, read, sid } = await server(t, {
      legacy: change === 'replaced legacy token',
      beforeRoutes: async (req, _res, next) => {
        if (req.path === authPath) {
          const session = await read();
          if (change === 'logout') await redis.del(key);
          else {
            if (change === 'backoff') session.renewal.retryAtMs = Number.MAX_SAFE_INTEGER;
            else session.securityToken.access_token = crypto.randomUUID();
            await redis.set(key, JSON.stringify(session), { expiration: 'KEEPTTL' });
          }
        }
        next();
      },
    });
    const result = await request(authPath, { headers: { cookie: sid, 'sec-fetch-site': 'same-origin' } });
    assert.equal(result.status, change === 'backoff' ? 503 : 401);
    if (result.status === 401) assert.equal(await result.json(), false);
    noCookies(result);
  });
}

test('the replacement CSRF cookie lasts as long as a persistent SID', async (t) => {
  const { beginLogin, finishLogin } = await server(t, { maxAge: twoHours });
  const finish = await finishLogin(await beginLogin(''));
  const expires = (name) => {
    const cookie = finish.headers.getSetCookie().find((v) => v.startsWith(name + '='));
    return Date.parse(/Expires=([^;]+)/i.exec(cookie)?.[1]);
  };
  assert.equal(expires('sid'), Date.now() + twoHours);
  assert.equal(expires('csrf'), expires('sid'));
});

for (const legacy of [true, false]) {
  test('same-origin authentication restores missing CSRF for a live SID, legacy=' + legacy, async (t) => {
    const { request, save, sid, calls } = await server(t, { legacy, maxAge: twoHours });
    const body = Buffer.from('{}');
    const auth = (site) => request(authPath, { headers: { cookie: sid, 'sec-fetch-site': site } });
    noCookies(await auth('cross-site'));
    assert.equal((await save(body, { cookie: sid })).status, 403);
    const result = await auth('same-origin');
    assert.equal(result.status, 200);
    const csrf = cookiesFrom(result);
    assert.ok(csrf.startsWith('csrf-') && !csrf.includes('sid='));
    const cookie = sid + '; ' + csrf;
    const res = await request('/fines/save', {
      method: 'PUT',
      body,
      headers: {
        cookie,
        'content-type': 'application/json',
        'content-digest': digest(body),
        ...(!legacy && { 'x-opal-login': result.headers.get('x-opal-login') }),
      },
    });
    assert.equal(res.status, 200);
    noCookies(res);
    assert.equal(calls.length, 1);
  });
}

for (const [maxAge, missingCsrf, afterLogout, path = authPath, earlyParser = false] of [
  [twoHours, false, false],
  [twoHours, true, false],
  [null, false, false],
  [null, false, true],
  [twoHours, true, true, statePath, true],
  [twoHours, false, true, '/expiry', cookieParser(crypto.randomUUID())],
]) {
  test(`a delayed session edit cannot replace newer cookies on ${path}, maxAge=${maxAge}, missing CSRF=${missingCsrf}, after logout=${afterLogout}`, async (t) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { request, sid, cookie, beginLogin, finishLogin } = await server(t, {
      maxAge,
      sameSite: afterLogout ? 'none' : true,
      earlyParser,
      beforeRoutes: async (req, res, next) => {
        if (req.get('x-wait')) {
          if (maxAge === null) req.session.cookie.maxAge = twoHours;
          req.session.page = 'previous';
          res.cookie('ordinary', 'keep');
          started.resolve();
          await release.promise;
        }
        next();
      },
    });
    if (afterLogout) assert.equal((await request('/end')).status, 302);
    const delayed = request(path, {
      headers: { cookie: missingCsrf ? sid : cookie, 'x-wait': 'true', 'sec-fetch-site': 'same-origin' },
    });
    await started.promise;
    const winner = await finishLogin(await beginLogin());
    release.resolve();
    const late = await delayed;
    assert.equal(winner.status, 302);
    if (afterLogout) assert.equal(late.status, path === '/expiry' ? 200 : 401);
    const merged = mergeCookies(cookiesFrom(winner), cookiesFrom(late));
    assert.equal((await request(authPath, { headers: { cookie: merged } })).status, 200);
    const names = late.headers.getSetCookie().map((v) => v.split('=')[0]);
    assert.deepEqual(names, ['ordinary']);
  });
}

test('an earlier unsigned cookie parser still permits signed callback correlation', async (t) => {
  const { request } = await server(t, { earlyParser: true, sameSite: 'lax' });
  const headers = { 'x-forwarded-proto': 'https' };
  const start = await request('/start', { headers });
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const pointer = cookiesFrom(start)
    .split('; ')
    .find((part) => part.startsWith('opal-login-sid-'));
  assert.ok(pointer);
  const finish = (cookie) =>
    request('/finish', {
      method: 'POST',
      headers: { ...headers, cookie },
      body: new URLSearchParams({ state, code: crypto.randomUUID() }),
    });
  assert.equal((await finish(pointer + 'x')).status, 303);
  assert.equal((await finish(pointer)).status, 302);
});
