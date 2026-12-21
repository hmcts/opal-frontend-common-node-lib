import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdRenewal } from './fixtures.mjs';
import { authPath, cookiesFrom, server } from './server.mjs';

const twoHours = 2 * 60 * 60 * 1000;

test('the callback saves MSAL credentials on the existing session and the first Save after two hours renews once', async (t) => {
  const { finishLogin, request, read, sid, save, calls, provider, credentials } = await server(t);
  const login = await finishLogin();
  assert.equal(login.status, 302);
  const { renewal } = await read();
  assert.ok(renewal.credentials.cache && renewal.credentials.accessToken !== credentials.accessToken);
  assert.ok(calls[0].headers.authorization === 'Bearer ' + renewal.credentials.accessToken);

  const auth = await request(authPath, { headers: { cookie: sid } });
  assert.equal(auth.status, 200);
  const csrf = cookiesFrom(auth)
    .split('; ')
    .find((cookie) => cookie.startsWith('csrf='));
  const body = Buffer.from('{"value":"preserve these edits"}');
  t.mock.timers.tick(twoHours);
  const response = await save(body, { cookie: sid + '; ' + csrf });
  assert.equal(response.status, 200);
  assert.equal(provider.renewals, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'PUT');
  assert.deepEqual(calls[1].body, body);
  assert.ok(calls[1].headers.authorization === 'Bearer ' + (await read()).renewal.credentials.accessToken);
});

test('a rejected user check cannot publish a renewable session', async (t) => {
  const { finishLogin, calls, upstream } = await server(t);
  upstream.status = 403;
  const response = await finishLogin('');
  assert.equal(calls.length, 1);
  assert.equal(response.status, 303);
  assert.ok(!cookiesFrom(response).includes('sid='));
});

test('logout removes the access-only session that an older pod would still accept', async (t) => {
  const { request, redis, key, read, credentials } = await server(t);
  const { cookie } = await read();
  const session = { cookie, securityToken: { access_token: credentials.accessToken } };
  await redis.set(key, JSON.stringify(session), { expiration: { type: 'KEEPTTL' } });

  const logout = await request('/end');
  assert.equal(logout.status, 302);
  assert.equal(await redis.exists(key), 0);
});

test('logout clears an unreadable MSAL session only with its signed session cookie', async (t) => {
  const { request, id, redis, key, read, provider } = await server(t);
  const session = await read();
  session.renewal.credentials.cache = '{';
  await redis.set(key, JSON.stringify(session), { expiration: { type: 'KEEPTTL' } });

  await request('/end', { headers: { cookie: 'sid=' + id } });
  assert.equal(await redis.exists(key), 1);

  const logout = await request('/end');
  assert.equal(logout.status, 302);
  assert.equal(await redis.exists(key), 0);
  assert.equal(provider.renewals, 0);
});

test(
  'logout revokes the session before redirecting and an in-flight renewal cannot restore it',
  { timeout: 6000 },
  async (t) => {
    const { request, redis, read, permissionsKey, provider, calls, save } = await server(t);
    await redis.set(permissionsKey, '{}', { EX: 120 });
    t.mock.timers.tick(twoHours);
    const gate = holdRenewal(provider);
    t.after(gate.release);
    const saving = save(Buffer.from('{}'));
    await Promise.race([gate.started, saving.then(() => assert.fail('Save did not attempt renewal'))]);
    const logout = await request('/end');
    assert.equal(logout.status, 302);
    assert.ok(new URL(logout.headers.get('location')).pathname.endsWith('/oauth2/v2.0/logout'));
    assert.equal(await read(), null);
    assert.equal(await redis.exists(permissionsKey), 0);

    gate.release();
    assert.equal((await saving).status, 401);
    assert.equal(calls.length, 0);
    assert.equal(await read(), null);
  },
);
