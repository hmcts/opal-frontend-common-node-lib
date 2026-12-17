import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import ExpiryConfiguration from '../../dist/interfaces/session-expiry-config.js';
import SecurityToken from '../../dist/interfaces/securityToken.js';
import { Routes } from '../../dist/routes/index.js';

function setupRoutes(ssoEnabled) {
  const get = new Map();
  const post = new Map();
  const options = {
    app: { use() {}, get: get.set.bind(get), post: post.set.bind(post) },
    ssoEnabled,
    expiryConfiguration: Object.assign(new ExpiryConfiguration(), {
      testMode: false,
      expiryTimeInMilliseconds: 60_000,
      warningThresholdInMilliseconds: 10_000,
      maxSessionLifetimeInMilliseconds: 30_000,
    }),
    routesConfiguration: {
      clientId: 'client-fixture',
      clientSecret: 'secret-fixture',
      tenantId: 'tenant-fixture',
      microsoftUrl: 'https://login.microsoftonline.com/',
      frontendHostname: 'https://frontend.example.invalid',
    },
    ssoConfiguration: {
      login: '/sso/login',
      loginCallback: '/sso/callback',
      logout: '/sso/logout',
      logoutCallback: '/sso/logged-out',
      authenticated: '/sso/authenticated',
    },
    sessionConfiguration: { sessionExpiryUrl: '/session/expiry' },
    userStateConfiguration: { routePath: '/user-state' },
    proxyConfiguration: { opalUserServiceUrl: 'https://user-service.example.invalid' },
    opalUserServiceConfig: {},
  };
  return { get, post, options };
}

function createResponse(t) {
  const res = {
    setHeader: t.mock.fn(),
    header: t.mock.fn(),
    status: t.mock.fn(() => res),
    send: t.mock.fn(),
    json: t.mock.fn(),
  };
  return res;
}

test('passes the configured lifetime and warning threshold to the session expiry route', async (t) => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { get, options } = setupRoutes(true);
  new Routes().enableFor(options);
  const payload = Buffer.from(JSON.stringify({ exp: (now + 60_000) / 1000 })).toString('base64url');
  const securityToken = Object.assign(new SecurityToken(), { access_token: `header.${payload}.signature` });
  const req = { session: { securityToken } };
  const res = createResponse(t);

  await get.get('/session/expiry')(req, res);

  const [body] = res.send.mock.calls[0].arguments;
  assert.equal(Date.parse(body.expiry), now + 30_000);
  assert.equal(body.absoluteExpiry, new Date(now + 30_000).toISOString());
  assert.equal(body.warningThresholdInMilliseconds, 10_000);
  assert.ok(get.has('/user-state'));
});

test('registers silent renewal as POST and forwards cache errors to Express', async (t) => {
  const { get, post, options } = setupRoutes(true);
  new Routes().enableFor(options);
  assert.ok(post.has('/sso/callback'));
  assert.ok(!get.has('/sso/silent-renew'));
  const renew = post.get('/sso/silent-renew');
  const res = createResponse(t);
  const next = t.mock.fn();

  const req = { session: {} };
  await renew(req, res, next);
  assert.equal(req.session, undefined);
  assert.deepEqual(res.json.mock.calls[0].arguments, [{ status: 'interaction-required' }]);
  assert.equal(next.mock.callCount(), 0);

  await renew({ session: { msalTokenCache: 'invalid JSON' } }, res, next);
  assert.equal(next.mock.callCount(), 1);
  assert.ok(next.mock.calls[0].arguments[0] instanceof Error);
});

test('stub routing passes the configured deadline to the login callback', async (t) => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  t.mock.method(axios, 'get', async () => ({ data: 'access-fixture' }));
  const { get, post, options } = setupRoutes(false);
  new Routes().enableFor(options);
  const req = { query: { email: 'fixture@example.invalid' }, session: { save: (callback) => callback() } };
  const res = { redirect: t.mock.fn() };
  const next = t.mock.fn();

  await get.get('/sso/callback')(req, res, next);

  assert.equal(Date.parse(req.session.absoluteExpiresAt), now + 30_000);
  assert.deepEqual(res.redirect.mock.calls[0].arguments, ['/']);
  assert.equal(next.mock.callCount(), 0);
  assert.ok(!post.has('/sso/silent-renew'));
});

test('rejects incomplete route configuration at startup', () => {
  const { options } = setupRoutes(true);
  assert.throws(() => new Routes().enableFor({ ...options, proxyConfiguration: {} }), /Missing opalUserServiceUrl/);
  assert.throws(
    () => new Routes().enableFor({ ...options, routesConfiguration: { ...options.routesConfiguration, tenantId: '' } }),
    /Missing essential SSO configuration fields/,
  );
});

test('authentication and user-state routes initialize older sessions with the configured lifetime', async (t) => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const payload = Buffer.from(JSON.stringify({ exp: (now + 60_000) / 1000 })).toString('base64url');
  const securityToken = { access_token: `header.${payload}.signature` };
  const { get, options } = setupRoutes(true);
  new Routes().enableFor(options);

  for (const [path, expectStatus] of [
    ['/sso/authenticated', 200],
    ['/user-state', 401],
  ]) {
    const req = { session: { securityToken } };
    const res = { ...createResponse(t), sendStatus: t.mock.fn() };
    await get.get(path)(req, res);

    assert.equal(Date.parse(req.session.absoluteExpiresAt), now + 30_000);
    const statusCalls = path === '/user-state' ? res.sendStatus.mock.calls : res.status.mock.calls;
    assert.deepEqual(statusCalls[0].arguments, [expectStatus]);
  }
});

test('stub authentication rejects a live access token after the session deadline', async (t) => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const payload = Buffer.from(JSON.stringify({ exp: (now + 60_000) / 1000 })).toString('base64url');
  const { get, options } = setupRoutes(false);
  new Routes().enableFor(options);
  const res = createResponse(t);
  await get.get('/sso/authenticated')(
    {
      session: {
        securityToken: { access_token: `header.${payload}.signature` },
        absoluteExpiresAt: new Date(now - 1).toISOString(),
      },
    },
    res,
  );

  assert.deepEqual(res.status.mock.calls[0].arguments, [401]);
  assert.deepEqual(res.send.mock.calls[0].arguments, [false]);
});
