import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import ssoLoginCallback from '../../dist/sso/sso-login-callback.js';
import stubLoginCallback from '../../dist/stubs/sso/sso-login-callback.stub.js';

const now = Date.parse('2030-01-01T00:00:00Z');
const frontendHostname = 'https://frontend.example.invalid';
const opalUserServiceUrl = 'https://user-service.example.invalid';

function createSsoOptions(t) {
  const redirect = t.mock.fn();
  const save = t.mock.fn((callback) => callback());
  const acquireTokenByCode = t.mock.fn(async () => ({
    idTokenClaims: {},
    accessToken: 'access-fixture',
    account: { homeAccountId: 'account-fixture' },
  }));

  return {
    req: { body: { code: 'code-fixture' }, session: { save, testExpiry: 'previous-simulation' } },
    res: { redirect },
    msalInstance: {
      acquireTokenByCode,
      getTokenCache: () => ({ serialize: () => 'cache-fixture' }),
    },
    ssoLoginCallback: '/sso/callback',
    frontendHostname,
    internalServerErrorPath: '/error',
    clientId: 'client-fixture',
    maxSessionLifetimeInMilliseconds: 60_000,
    opalUserServiceConfig: { userStateUrl: '/user-state', retryAttempts: 1 },
    opalUserServiceUrl,
  };
}

test('SSO login saves the account, cache and configured deadline before redirecting', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const options = createSsoOptions(t);
  options.req.session.absoluteExpiresAt = new Date(now - 1).toISOString();
  const lookup = t.mock.method(axios, 'get', async () => ({ status: 200, data: {}, headers: {} }));

  await ssoLoginCallback(options);

  const { session } = options.req;
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(session.securityToken, {
    user_state: undefined,
    access_token: 'access-fixture',
    accountHomeId: 'account-fixture',
  });
  assert.equal(session.msalTokenCache, 'cache-fixture');
  assert.equal(session.testExpiry, undefined);
  assert.equal(Date.parse(session.absoluteExpiresAt), now + 60_000);
  assert.equal(session.save.mock.callCount(), 1);
  assert.deepEqual(options.res.redirect.mock.calls[0].arguments, [frontendHostname]);
});

test('SSO login redirects to the error page when the callback has no code', async (t) => {
  const options = createSsoOptions(t);
  options.req.body = {};

  await ssoLoginCallback(options);

  assert.equal(options.msalInstance.acquireTokenByCode.mock.callCount(), 0);
  assert.equal(options.req.session.save.mock.callCount(), 0);
  assert.deepEqual(options.res.redirect.mock.calls[0].arguments, [303, `${frontendHostname}/error`]);
});

for (const [description, data, lifetime] of [
  ['structured', { access_token: 'access-fixture' }, 60_000],
  ['plain', 'access-fixture', undefined],
]) {
  test(`stub login accepts a ${description} response and stores the session deadline`, async (t) => {
    t.mock.method(Date, 'now', () => now);
    t.mock.method(axios, 'get', async () => ({ data }));
    const req = {
      query: { email: 'fixture@example.invalid' },
      session: {
        absoluteExpiresAt: new Date(now - 1).toISOString(),
        save: t.mock.fn((callback) => callback()),
      },
    };
    const res = { redirect: t.mock.fn() };
    const next = t.mock.fn();

    await stubLoginCallback(req, res, next, opalUserServiceUrl, lifetime);

    assert.equal(req.session.securityToken.access_token, 'access-fixture');
    assert.equal(Date.parse(req.session.absoluteExpiresAt), now + (lifetime ?? 36_000_000));
    assert.equal(req.session.save.mock.callCount(), 1);
    assert.deepEqual(res.redirect.mock.calls[0].arguments, ['/']);
    assert.equal(next.mock.callCount(), 0);
  });
}

test('stub login passes a save error to Express without redirecting', async (t) => {
  const failure = new Error('session store unavailable');
  t.mock.method(axios, 'get', async () => ({ data: 'access-fixture' }));
  const req = {
    query: { email: 'fixture@example.invalid' },
    session: { save: (callback) => callback(failure) },
  };
  const res = { redirect: t.mock.fn() };
  const next = t.mock.fn();

  await stubLoginCallback(req, res, next, opalUserServiceUrl);

  assert.deepEqual(next.mock.calls[0].arguments, [failure]);
  assert.equal(res.redirect.mock.callCount(), 0);
});

test('SSO login retries a transient exchange failure before saving the session', async (t) => {
  const options = createSsoOptions(t);
  t.mock.method(axios, 'get', async () => ({ status: 200, data: {}, headers: {} }));
  const acquire = options.msalInstance.acquireTokenByCode;
  acquire.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
  });

  await ssoLoginCallback(options);

  assert.equal(acquire.mock.callCount(), 2);
  assert.equal(options.req.session.save.mock.callCount(), 1);
  assert.deepEqual(options.res.redirect.mock.calls[0].arguments, [frontendHostname]);
});

test('SSO login rejects an incomplete MSAL result without saving the session', async (t) => {
  const options = createSsoOptions(t);
  options.msalInstance.acquireTokenByCode.mock.mockImplementation(async () => ({ idTokenClaims: {} }));
  const lookup = t.mock.method(axios, 'get', async () => assert.fail('unexpected user service request'));

  await ssoLoginCallback(options);

  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(options.req.session.save.mock.callCount(), 0);
  assert.deepEqual(options.res.redirect.mock.calls[0].arguments, [303, `${frontendHostname}/error`]);
});

test('SSO login leaves the session unauthenticated when the user check fails', async (t) => {
  const options = createSsoOptions(t);
  t.mock.method(axios, 'get', async () => ({ status: 403, data: {}, headers: {} }));

  await ssoLoginCallback(options);

  assert.equal(options.req.session.securityToken, undefined);
  assert.equal(options.req.session.absoluteExpiresAt, undefined);
  assert.equal(options.req.session.save.mock.callCount(), 0);
  assert.deepEqual(options.res.redirect.mock.calls[0].arguments, [303, `${frontendHostname}/error`]);
});

test('stub login rejects an incomplete token response without saving a session', async (t) => {
  t.mock.method(axios, 'get', async () => ({ data: {} }));
  const req = {
    query: { email: 'fixture@example.invalid' },
    session: { save: t.mock.fn() },
  };
  const res = { redirect: t.mock.fn() };
  const next = t.mock.fn();

  await stubLoginCallback(req, res, next, opalUserServiceUrl);

  assert.match(next.mock.calls[0].arguments[0].message, /missing access_token/);
  assert.equal(req.session.save.mock.callCount(), 0);
  assert.equal(res.redirect.mock.callCount(), 0);
});
