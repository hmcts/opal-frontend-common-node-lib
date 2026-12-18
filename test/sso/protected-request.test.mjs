import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { Settings } from 'luxon';
import SessionStorage from '../../dist/session/session-storage/index.js';
import { Routes } from '../../dist/routes/index.js';
import { withBoundedRetry } from '../../dist/services/opal-user-service-retry.js';
import { holdRenewal, identityProvider } from './fixtures.mjs';
import { apiPath, authPath, digest, options, server, statePath } from './server.mjs';

const twoHours = 7_200_000;
const bytes = Buffer.from('{ "example": "£" }\n');
const marker = 'x-opal-session';
const context = 'x-opal-login';

function nextSessionLoad(t, store) {
  const loaded = Promise.withResolvers();
  const get = store.get.bind(store);
  t.mock.method(
    store,
    'get',
    (id, done) =>
      get(id, (err, session) => {
        done(err, session);
        loaded.resolve();
      }),
    { times: 1 },
  );

  return loaded.promise;
}

async function blocked(response, reason, boolean = false) {
  assert.equal(response.status, reason === 'unavailable' ? 503 : 401);
  assert.equal(response.headers.get(marker), reason);
  assert.equal(response.headers.get(context), null);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const body = await response.json();
  if (boolean) assert.equal(body, false);
  else {
    assert.match(response.headers.get('content-type'), /application\/problem\+json/);
    assert.equal(body.status, response.status);
    assert.equal(body.retriable, false);
  }
}

test(
  'Save after two hours waits for one exchange alongside a concurrent read and forwards the exact bytes once',
  { timeout: 7000 },
  async (t) => {
    const { provider, save, request, read, calls, credentials, store } = await server(t);
    t.mock.timers.tick(twoHours);
    const gate = holdRenewal(provider);
    t.after(gate.release);
    const headers = {
      'if-match': '"7"',
      'business-unit-id': '42',
      'content-digest': digest(bytes),
      traceparent:
        '00-' + randomUUID().replaceAll('-', '') + '-' + randomUUID().replaceAll('-', '').slice(0, 16) + '-01',
    };
    const saving = save(bytes, { ...headers, authorization: randomUUID(), [marker]: randomUUID() });
    const first = await Promise.race([gate.started.then(() => 'renewing'), saving.then(() => 'dispatched')]);
    assert.equal(first, 'renewing');
    const waiting = Promise.withResolvers();
    const readLive = store.credentials.read.bind(store.credentials);
    t.mock.method(store.credentials, 'read', async (...args) => {
      const snapshot = await readLive(...args);
      if (snapshot.session?.renewal?.renewalLock) waiting.resolve();
      return snapshot;
    });
    const reading = request('/rm/lookup');
    await waiting.promise;
    assert.equal(calls.length, 0);
    assert.equal(provider.renewals, 1);
    gate.release();
    const results = await Promise.all([saving, reading]);
    for (const res of results) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get(marker), null);
      assert.equal(res.headers.get(context), null);
    }
    assert.equal(calls.length, 2);
    const writes = calls.filter((call) => call.method === 'PUT');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].url, '/save');
    assert.ok(writes[0].body.equals(bytes));
    for (const [key, value] of Object.entries(headers)) assert.equal(writes[0].headers[key], value);
    const { renewal, securityToken } = await read();
    assert.equal(renewal.version, 2);
    assert.ok(!securityToken && renewal.credentials.accessToken !== credentials.accessToken);
    assert.ok(calls.every((call) => call.headers.authorization === 'Bearer ' + renewal.credentials.accessToken));
    assert.ok(calls.every((call) => !call.headers[context] && !call.headers[marker]));
    assert.equal(provider.renewals, 1);
  },
);

for (const lifetime of [180, 0]) {
  test(
    'a split Save shares the concurrent read result with ' + lifetime + ' seconds left',
    { timeout: 5000 },
    async (t) => {
      const { url, cookie, loginContext, provider, store, request, read, calls } = await server(t);
      t.mock.timers.tick(twoHours);
      const loaded = nextSessionLoad(t, store);
      const req = http.request(url + apiPath, {
        method: 'PUT',
        headers: {
          cookie,
          [context]: loginContext,
          'content-type': 'application/json',
          'content-length': bytes.length,
          'content-digest': digest(bytes),
        },
      });
      const result = once(req, 'response');
      req.write(bytes.subarray(0, 2));
      await loaded;
      provider.expiresIn = lifetime;
      const auth = await request(authPath);
      // A second grant would hide an unusable result or fail a Save that could already proceed.
      provider.response = () => Response.json({}, { status: 503 });
      req.end(bytes.subarray(2));
      const [response] = await result;
      response.resume();
      assert.equal(provider.renewals, 1);
      const { renewal } = await read();
      assert.equal(renewal.version, 2);
      if (!lifetime) {
        await blocked(auth, 'unavailable');
        assert.equal(response.statusCode, 503);
        assert.equal(response.headers[marker], 'unavailable');
        assert.equal(calls.length, 0);
        return;
      }
      assert.equal(auth.status, 200);
      assert.equal(response.statusCode, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'PUT');
      assert.ok(calls[0].body.equals(bytes));
      assert.ok(calls[0].headers.authorization === 'Bearer ' + renewal.credentials.accessToken);
    },
  );
}

test('a multipart upload retains the boundary and binary body across renewal', async (t) => {
  const { request, loginContext, provider, calls, read } = await server(t);
  t.mock.timers.tick(twoHours);
  const boundary = randomUUID();
  const type = 'multipart/form-data; boundary=' + boundary;
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="part"\r\n\r\n'),
    Buffer.alloc(2 * 1024 * 1024, 0xff),
    Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);
  const res = await request('/files/upload', {
    method: 'POST',
    headers: { 'content-type': type, [context]: loginContext },
    body,
  });
  assert.equal(res.status, 200);
  assert.equal(provider.renewals, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['content-type'], type);
  assert.ok(calls[0].body.equals(body));
  assert.ok(calls[0].headers.authorization === 'Bearer ' + (await read()).renewal.credentials.accessToken);
});

test(
  'multipart starts streaming after renewal and logout cannot recall bytes already sent',
  { timeout: 6000 },
  async (t) => {
    const { url, cookie, loginContext, provider, calls, redis, key, upstream, store } = await server(t);
    const loaded = nextSessionLoad(t, store);
    t.mock.timers.tick(twoHours);
    const gate = holdRenewal(provider);
    t.after(gate.release);
    const started = Promise.withResolvers();
    upstream.onChunk = started.resolve;
    const req = http.request(url + '/files/upload', {
      method: 'POST',
      headers: {
        cookie,
        [context]: loginContext,
        'content-type': 'multipart/form-data; boundary=example',
      },
    });
    const response = once(req, 'response');
    const first = Buffer.from('--example\r\nContent-Disposition: form-data; name="file"\r\n\r\ndata');
    const last = Buffer.from('\r\n--example--\r\n');
    req.flushHeaders();
    await loaded;
    req.write(first);
    await gate.started;
    assert.equal(calls.length, 0);
    gate.release();
    await started.promise;
    await redis.del(key);
    req.end(last);
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 200);
    assert.equal(provider.renewals, 1);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].body.equals(Buffer.concat([first, last])));
    assert.equal(await redis.exists(key), 0);
  },
);

test('chunked JSON with 100-continue forwards once under the server credential', { timeout: 5000 }, async (t) => {
  const { url, cookie, loginContext, calls, credentials } = await server(t);
  const req = http.request(url + apiPath, {
    method: 'POST',
    headers: {
      cookie,
      [context]: loginContext,
      expect: '100-continue',
      'content-type': 'application/json',
      'content-digest': digest(bytes),
      authorization: randomUUID(),
    },
  });
  const result = once(req, 'response');
  req.write(bytes.subarray(0, 2));
  req.end(bytes.subarray(2));
  const [res] = await result;
  res.resume();
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].body.equals(bytes));
  assert.ok(calls[0].headers.authorization === 'Bearer ' + credentials.accessToken);
});

test('chunked JSON with a declared trailer forwards once with a content length', { timeout: 5000 }, async (t) => {
  const { url, cookie, loginContext, calls } = await server(t);
  const contentDigest = digest(bytes);
  const req = http.request(url + apiPath, {
    method: 'POST',
    headers: {
      cookie,
      [context]: loginContext,
      'content-type': 'application/json',
      'content-digest': contentDigest,
      'transfer-encoding': 'chunked',
      trailer: 'x-example-trailer',
    },
  });
  const result = once(req, 'response');
  req.write(bytes.subarray(0, 2));
  req.addTrailers({ 'x-example-trailer': 'example' });
  req.end(bytes.subarray(2));
  const [res] = await result;
  res.resume();

  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, bytes);
  assert.equal(calls[0].headers['content-length'], String(bytes.length));
  assert.equal(calls[0].headers['content-digest'], contentDigest);
  assert.equal(calls[0].headers['transfer-encoding'], undefined);
  assert.equal(calls[0].headers.trailer, undefined);
});

for (const route of [authPath, statePath, '/direct']) {
  test('configured SSO and direct handlers resolve once for ' + route, async (t) => {
    const { request, loginContext, calls, provider, read } = await server(t);
    provider.expiresIn = 180;
    t.mock.timers.tick(twoHours);
    const res = await request(route);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get(context) === loginContext);
    assert.equal(res.headers.get(marker), null);
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.equal(provider.renewals, 1);
    if (route === authPath) {
      assert.equal(await res.json(), true);
      assert.equal(calls.length, 0);
    } else {
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, '/state');
      assert.equal(calls[0].headers['x-new-login'], 'false');
      assert.ok(calls[0].headers.authorization === 'Bearer ' + (await read()).renewal.credentials.accessToken);
      assert.equal(res.headers.get('x-opal-user-state-cache-source'), 'redis-repopulated');
    }
  });
}

test('the same login context accompanies authentication and cached permissions', async (t) => {
  const { request, provider, calls, loginContext } = await server(t);
  for (const route of [authPath, statePath, '/direct']) {
    const response = await request(route);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get(context) === loginContext);
    if (route === '/direct') assert.equal(response.headers.get('x-opal-user-state-cache-source'), 'redis-hit');
  }
  assert.equal(calls.length, 1);
  assert.equal(provider.renewals, 0);
});

test('stale reads and missing or mismatched write contexts block before renewal and preserve the newer login', async (t) => {
  const { save, request, provider, calls, read, loginContext } = await server(t);
  t.mock.timers.tick(twoHours);
  const headers = { [context]: randomUUID() };
  for (const path of [authPath, statePath, '/direct', '/users/read'])
    await blocked(await request(path, { headers }), 'changed', path === authPath);
  await blocked(await save(bytes, headers), 'changed');
  await blocked(await request(apiPath, { method: 'DELETE' }), 'changed');
  assert.equal(calls.length, 0);
  assert.equal(provider.renewals, 0);
  assert.ok((await read()).renewal.loginContext === loginContext);
});

test('CSRF and digest failures with a live session stay unmarked and never renew', async (t) => {
  const { save, sid, provider, calls } = await server(t);
  t.mock.timers.tick(twoHours);
  for (const [headers, status] of [
    [{ cookie: sid }, 403],
    [{ cookie: sid + '; csrf=' + randomUUID() }, 403],
    [{ 'content-digest': digest(Buffer.from('other')) }, 400],
  ]) {
    const response = await save(bytes, headers);
    assert.equal(response.status, status);
    assert.equal(response.headers.get(marker), null);
  }
  assert.equal(calls.length, 0);
  assert.equal(provider.renewals, 0);
});

test('a missing session takes precedence over stale CSRF and preserves boolean authentication', async (t) => {
  const { request, save, redis, key, provider, calls } = await server(t);
  await redis.del(key);
  await blocked(await save(bytes), 'sign-in');
  await blocked(await request(authPath), 'sign-in', true);
  await blocked(await request(statePath), 'sign-in');
  await blocked(await request('/users/read'), 'sign-in');
  assert.equal(calls.length, 0);
  assert.equal(provider.renewals, 0);
});

for (const failure of ['unavailable', 'sign-in', 'changed', 'load', 'read', 'commit', 'expired', 'cache']) {
  test('zero upstream calls on ' + failure + ' during a protected write', async (t) => {
    const { save, provider, calls, redis, key, read, store } = await server(t);
    t.mock.timers.tick(twoHours);
    const fail = async () => {
      throw new Error('Simulated failure');
    };
    if (failure === 'load') t.mock.method(redis, 'get', fail);
    if (failure === 'read') t.mock.method(redis, 'eval', fail);
    if (failure === 'commit') t.mock.method(store.credentials, 'complete', fail);
    if (failure === 'expired') {
      const complete = store.credentials.complete.bind(store.credentials);
      t.mock.method(store.credentials, 'complete', async (...args) => {
        const done = await complete(...args);
        t.mock.timers.tick(twoHours);
        return done;
      });
    }
    if (failure === 'cache') {
      const session = await read();
      session.renewal.credentials.cache = '{';
      await redis.set(key, JSON.stringify(session));
    }
    if (failure === 'unavailable') provider.response = () => Response.json({}, { status: 503 });
    if (failure === 'sign-in')
      provider.response = () => Response.json({ error: 'interaction_required' }, { status: 400 });
    if (failure === 'changed') provider.claims.sub = randomUUID();
    const reason = ['sign-in', 'cache'].includes(failure)
      ? 'sign-in'
      : failure === 'changed'
        ? 'changed'
        : 'unavailable';
    await blocked(await save(bytes), reason);
    assert.equal(calls.length, 0);
    assert.equal(provider.renewals, ['load', 'read', 'cache'].includes(failure) ? 0 : 1);
  });
}

test('logout during multipart renewal prevents any dispatch', { timeout: 6000 }, async (t) => {
  const { provider, request, calls, redis, key, loginContext } = await server(t);
  t.mock.timers.tick(twoHours);
  const gate = holdRenewal(provider);
  t.after(gate.release);
  const sending = request('/files/upload', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=example', [context]: loginContext },
    body: '--example--\r\n',
  });
  await gate.started;
  await redis.del(key);
  gate.release();
  await blocked(await sending, 'sign-in');
  assert.equal(calls.length, 0);
  assert.equal(await redis.exists(key), 0);
});

test('an upstream rejection stays unmarked and is never replayed', async (t) => {
  const { upstream, provider, save, calls } = await server(t);
  t.mock.timers.tick(twoHours);
  upstream.status = 401;
  const res = await save(bytes);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get(marker), null);
  assert.equal(res.headers.get(context), null);
  assert.equal(calls.length, 1);
  assert.equal(provider.renewals, 1);
});

for (const [legacy, multipart] of [
  [false, false],
  [true, false],
  [false, true],
]) {
  const stage = multipart ? 'before the first multipart byte' : 'during JSON upload';
  test('logout ' + stage + ' blocks a warm write with legacy=' + legacy, { timeout: 5000 }, async (t) => {
    const { url, cookie, loginContext, redis, key, provider, calls, store } = await server(t, { legacy });
    const loaded = nextSessionLoad(t, store);
    const body = multipart ? Buffer.from('--example--\r\n') : bytes;
    const req = http.request(url + apiPath, {
      method: 'PUT',
      headers: {
        cookie,
        ...(!legacy && { [context]: loginContext }),
        'content-type': multipart ? 'multipart/form-data; boundary=example' : 'application/json',
        'content-digest': digest(body),
        'content-length': body.length,
      },
    });
    const response = once(req, 'response');
    if (multipart) req.flushHeaders();
    else req.write(body.subarray(0, 2));
    await loaded;
    // Finish logout after Express has loaded the session, while the last bytes are still outstanding.
    await redis.del(key);
    req.end(multipart ? body : body.subarray(2));
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers[marker], 'sign-in');
    assert.equal(provider.renewals, 0);
    assert.equal(calls.length, 0);
  });
}
for (const legacy of [true, false]) {
  test('permissions miss cannot dispatch a bearer that expired during lookup, legacy=' + legacy, async (t) => {
    const { redis, request, calls, provider, permissionsKey } = await server(t, { legacy });
    const get = redis.get.bind(redis);
    t.mock.method(redis, 'get', async (key) => {
      if (key === permissionsKey) t.mock.timers.tick(twoHours);
      return get(key);
    });
    await blocked(await request(statePath), legacy ? 'sign-in' : 'unavailable');
    assert.equal(calls.length, 0);
    assert.equal(provider.renewals, 0);
  });
}

test('permissions retry checks eligibility after the delay and keeps the original failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = Promise.withResolvers();
  const error = new Error('Temporary lookup failure');
  let connected = true;
  let attempts = 0;
  const result = withBoundedRetry(
    async () => {
      attempts++;
      throw error;
    },
    {
      maxAttempts: 2,
      delayMs: 200,
      shouldRetry: () => {
        failed.resolve();
        return true;
      },
      canRetry: () => connected,
    },
  );
  const rejected = assert.rejects(result, (actual) => actual === error);
  await failed.promise;
  connected = false;
  t.mock.timers.tick(200);
  await rejected;
  assert.equal(attempts, 1);
});

for (const scenario of ['valid', 'renewable expiry', 'legacy expiry']) {
  test('permissions retry after a connection reset with ' + scenario, async (t) => {
    const legacy = scenario === 'legacy expiry';
    const { request, provider, calls, upstream } = await server(t, { legacy });
    if (!legacy) {
      t.mock.timers.tick(twoHours);
      provider.expiresIn = 2;
    }
    upstream.dropFirstLookup = () => {
      if (scenario !== 'valid') t.mock.timers.tick(legacy ? twoHours : 2500);
    };
    const res = await request(statePath);
    const retry = scenario === 'valid';
    assert.equal(calls.length, retry ? 2 : 1);
    assert.equal(res.status, retry ? 200 : 502);
    assert.equal(res.headers.get(marker), null);
    if (!retry) assert.equal(res.headers.get(context), null);
    assert.ok(calls.every((call) => call.url === '/state' && call.headers['x-new-login'] === 'false'));
    assert.equal(provider.renewals, legacy ? 0 : 1);
  });
}

test('a failed initial Redis permissions lookup is marked, a downstream failure is not', async (t) => {
  const { redis, request, calls, permissionsKey, upstream } = await server(t);
  const get = redis.get.bind(redis);
  const failed = t.mock.method(redis, 'get', async (key) => {
    if (key === permissionsKey) throw new Error('Unavailable');
    return get(key);
  });
  await blocked(await request('/direct'), 'unavailable');
  assert.equal(calls.length, 0);
  failed.mock.restore();
  upstream.status = 503;
  const res = await request(statePath);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get(marker), null);
  assert.equal(res.headers.get(context), null);
  assert.equal(calls.length, 1);
});

test('a disconnected store cannot look like a missing login or a CSRF failure', async (t) => {
  const { store, save, request, calls } = await server(t);
  store.emit('disconnect');
  await blocked(await save(bytes), 'unavailable');
  await blocked(await request(authPath), 'unavailable');
  assert.equal(calls.length, 0);
});

for (const endpoint of [
  'redis://example.invalid:0',
  'rediss://example.invalid:000',
  'redis://example.invalid/1\t2',
  'rediss://example.invalid/1\n2',
  'redis://example.invalid/2 ',
  'redis://example.invalid/1/..',
  'rediss://example.invalid/0.5/../2',
  'redis://example.invalid/%2e%2e/3',
  'redis://example.invalid/-1',
  'redis://example.invalid/1.5',
  'redis://example.invalid/1.0000000000000001',
  'redis://example.invalid/9007199254740992',
  'unix:///tmp/example.sock?db=1 ',
  'unix:///tmp/example.sock?db=-1',
  'unix:///tmp/example.sock?db=-1e-400',
  'unix:///tmp/example.sock?db=',
]) {
  test('Redis startup rejects invalid port or database ' + JSON.stringify(endpoint), () => {
    // Test construction offline so a regression cannot connect to an unintended store.
    assert.throws(() => new SessionStorage().createRedisClient(endpoint), /Invalid Redis session configuration/);
  });
}

test('Redis startup still accepts TCP, TLS, database zero and Unix sockets', () => {
  const storage = new SessionStorage();
  for (const [endpoint, database] of [
    ['redis://example.invalid', undefined],
    ['redis://example.invalid/', undefined],
    ['redis://example.invalid?label=/1', undefined],
    ['rediss://example.invalid:6380/0', 0],
    ['redis://example.invalid/1', 1],
    ['rediss://[::1]:6380/12?label=/1#fragment', 12],
    ['unix:///tmp/example.sock?db=1', 1],
    ['unix:///tmp/example.sock?db=%31', 1],
  ]) {
    const client = storage.createRedisClient(endpoint);
    assert.equal(client.isOpen, false);
    assert.equal(client.options.database, database);
  }
});

test('malformed Redis settings fail startup without disclosing the connection string', () => {
  const value = randomUUID();
  for (const redisConnectionString of [
    value,
    'https://' + value + '.invalid',
    'redis://example.invalid/' + value,
    'redis://',
    'rediss://',
    'redis:///0',
  ]) {
    assert.throws(
      () =>
        new SessionStorage().enableFor(express(), { redisEnabled: true, redisConnectionString, secret: randomUUID() }),
      (err) => /redis/i.test(err.message) && !err.message.includes(value) && !JSON.stringify(err).includes(value),
    );
  }
});

test(
  'a client disconnect during renewal prevents dispatch even if the exchange succeeds',
  { timeout: 6000 },
  async (t) => {
    const { provider, save, calls, read } = await server(t);
    t.mock.timers.tick(twoHours);
    const gate = holdRenewal(provider);
    t.after(gate.release);
    const abort = new AbortController();
    const saving = save(bytes, {}, { signal: abort.signal });
    assert.equal(await Promise.race([gate.started.then(() => true), saving.then(() => false)]), true);
    abort.abort();
    await assert.rejects(saving, { name: 'AbortError' });
    await wait(30);
    gate.release();
    for (let i = 0; i < 100 && (await read()).renewal.version === 1; i++) await wait(10);
    assert.equal((await read()).renewal.version, 2);
    await wait(30);
    assert.equal(calls.length, 0);
  },
);

test('expiry, health and logout stay outside the renewal path', async (t) => {
  const { provider, request, calls } = await server(t);
  t.mock.timers.tick(twoHours);
  assert.deepEqual(await (await request('/expiry')).json(), { expiry: null, warningThresholdInMilliseconds: null });
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/end')).status, 302);
  assert.equal(provider.renewals, 0);
  assert.equal(calls.length, 0);
});

test('an access-only SSO session works until expiry, then needs sign-in', async (t) => {
  const { request, provider, calls, credentials } = await server(t, { legacy: true });
  for (const path of [authPath, '/direct', statePath, apiPath]) {
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(context), null);
  }
  await blocked(await request(apiPath, { method: 'DELETE', headers: { [context]: randomUUID() } }), 'changed');
  assert.equal((await request(apiPath, { method: 'DELETE' })).status, 200);
  assert.ok(calls.every((c) => c.headers.authorization === 'Bearer ' + credentials.accessToken));
  const expiry = await (await request('/expiry')).json();
  assert.ok(expiry.expiry);
  assert.equal(expiry.warningThresholdInMilliseconds, 60000);
  t.mock.timers.tick(twoHours);
  await blocked(await request(apiPath, { method: 'DELETE' }), 'sign-in');
  await blocked(await request(authPath), 'sign-in', true);
  assert.equal(provider.renewals, 0);
  assert.equal(calls.length, 3);
});

for (const valid of [true, false]) {
  test('legacy writes across the UK repeated hour, valid=' + valid, async (t) => {
    const previousZone = Settings.defaultZone;
    t.after(() => {
      Settings.defaultZone = previousZone;
    });
    Settings.defaultZone = 'Europe/London';
    // 01:50 BST precedes 01:10 GMT on the same day.
    const before = Date.parse('2026-10-25T00:50:00Z');
    const after = Date.parse('2026-10-25T01:10:00Z');
    const expiry = valid ? after : before;
    const { request, calls, provider } = await server(t, { legacy: true, issuedAt: expiry - 3600000 });
    t.mock.timers.setTime(valid ? before : after);
    const res = await request(apiPath, { method: 'DELETE' });
    if (valid) assert.equal(res.status, 200);
    else await blocked(res, 'sign-in');
    assert.equal(calls.length, valid ? 1 : 0);
    assert.equal(provider.renewals, 0);
  });
}

test('an unreadable legacy bearer cannot authenticate or reach the API', async (t) => {
  const { request, redis, key, read, calls, provider } = await server(t, { legacy: true });
  const session = await read();
  session.securityToken.access_token = randomUUID();
  await redis.set(key, JSON.stringify(session));
  await blocked(await request(authPath), 'sign-in', true);
  await blocked(await request(apiPath, { method: 'DELETE' }), 'sign-in');
  assert.equal(provider.renewals, 0);
  assert.equal(calls.length, 0);
});

test('a failed live recheck blocks an access-only write', async (t) => {
  const { request, store, calls, provider } = await server(t, { legacy: true });
  const get = store.get.bind(store);
  t.mock.method(store, 'get', (id, done) => (done ? get(id, done) : Promise.reject(new Error('Unavailable'))));
  await blocked(await request(apiPath, { method: 'DELETE' }), 'unavailable');
  assert.equal(calls.length, 0);
  assert.equal(provider.renewals, 0);
});

for (const redisEnabled of [false, true]) {
  test('stub routes need no login header or renewal with Redis=' + redisEnabled, async (t) => {
    const { request, provider, calls, credentials } = await server(t, { sso: false, redisEnabled });
    assert.equal((await request(authPath)).status, 200);
    const res = await request(apiPath, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(context), null);
    assert.equal(provider.renewals, 0);
    assert.equal(calls[0].url, '/testing-support/token/user');
    assert.ok(calls[1].headers.authorization === 'Bearer ' + credentials.accessToken);
    assert.equal((await (await request('/expiry')).json()).warningThresholdInMilliseconds, 60000);
    if (redisEnabled) assert.equal((await request(statePath)).status, 200);
    const logout = await request('/end');
    assert.equal(logout.status, 302);
    assert.ok(logout.headers.getSetCookie().some((value) => value.startsWith('sid=;')));
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });
}

test('SSO startup rejects missing Redis session storage', (t) => {
  const { config } = identityProvider(t);
  assert.throws(
    () =>
      new Routes().enableFor(
        options(express(), { ...config, frontendHostname: 'https://example.invalid' }, 'http://localhost'),
      ),
    /redis/i,
  );
});

test('SSO requires a configured HTTP(S) origin even with a Redis store', async (t) => {
  const { app, provider } = await server(t, { sso: false });
  for (const frontendHostname of [
    '',
    'invalid',
    'file:///tmp/app',
    'https:example.invalid',
    'https://name@example.invalid',
    'https://example.invalid ',
    ' https://example.invalid',
    'https://example.invalid/app\t',
    'https://exam\rple.invalid/app',
    'https://example.invalid/ap\np',
    'https://example.invalid:84\t43/app',
    'https://example.invalid/ap\x7fp',
    'https://example.invalid?query',
    'https://example.invalid?',
    'https://example.invalid#',
  ]) {
    assert.throws(
      () => new Routes().enableFor(options(app, { ...provider.config, frontendHostname }, 'http://localhost')),
      /frontendHostname/,
    );
  }
});

test('SSO startup accepts a frontend URL with a port and path prefix', async (t) => {
  const { app, provider, store } = await server(t, { sso: false });
  const frontendHostname = 'https://example.invalid:8443/app';
  new Routes().enableFor(options(app, { ...provider.config, frontendHostname }, 'http://localhost'));
  assert.equal(store.origin, 'https://example.invalid:8443');
});

test('expiry ignores any legacy countdown on a renewable session', async (t) => {
  const { redis, key, read, request, credentials, provider } = await server(t);
  const live = await read();
  live.securityToken = { access_token: credentials.accessToken };
  await redis.set(key, JSON.stringify(live));
  const response = await request('/expiry');
  assert.deepEqual(await response.json(), { expiry: null, warningThresholdInMilliseconds: null });
  assert.equal(provider.renewals, 0);
});

test('auth denial returns false', async (t) => {
  const { provider, request, calls } = await server(t);
  t.mock.timers.tick(twoHours);
  provider.response = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await blocked(await request(authPath), 'sign-in', true);
  assert.equal(provider.renewals, 1);
  assert.equal(calls.length, 0);
});

test('the configured callback accepts a form POST without an existing session', async (t) => {
  const { redis, key, request, calls, provider } = await server(t);
  await redis.del(key);
  const res = await request('/finish', { method: 'POST', body: new URLSearchParams() });
  assert.equal(res.status, 303);
  assert.equal(calls.length, 0);
  assert.equal(provider.renewals, 0);
});
