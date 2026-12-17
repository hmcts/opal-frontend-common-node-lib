import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InteractionRequiredAuthError } from '@azure/msal-node';
import ssoLogoutCallback from '../../dist/sso/sso-logout-callback.js';
import ssoSilentRenew from '../../dist/sso/sso-silent-renew.js';

const createResponse = () => ({
  statusCode: undefined,
  body: undefined,
  headers: {},
  setHeader(name, value) {
    this.headers[name] = value;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const createRequest = (securityToken) => {
  const session = {
    securityToken,
    save(callback) {
      callback();
    },
    destroy(callback) {
      stored = false;
      callback();
    },
  };
  let stored = true;
  return {
    session,
    sessionID: 'session-fixture',
    sessionStore: {
      get(_id, callback) {
        callback(null, stored ? { ...session } : null);
      },
      set(_id, data, callback) {
        session.save((error) => {
          if (!error) {
            delete session.testExpiry;
            Object.assign(session, data);
            stored = true;
          }
          callback(error);
        });
      },
    },
  };
};

test('returns interaction-required when the session has no MSAL account id', async () => {
  const req = createRequest({
    access_token: 'old-token',
  });
  const res = createResponse();
  let acquireTokenSilentCalled = false;
  const msalInstance = {
    getTokenCache: () => ({ getAccountByHomeId: async () => null }),
    acquireTokenSilent: async () => {
      acquireTokenSilentCalled = true;
    },
  };

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.equal(acquireTokenSilentCalled, false);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body, { status: 'interaction-required' });
});

test('uses MSAL silent acquisition and persists the renewed token and cache before responding', async () => {
  const req = createRequest({
    access_token: 'old-token',
    accountHomeId: 'account-id',
  });
  req.session.testExpiry = '2026-12-07T12:00:00.000Z';
  const res = createResponse();
  const account = { homeAccountId: 'account-id' };
  const expiresOn = new Date('2026-12-07T12:00:00.000Z');
  let saved = false;
  let silentRequest;
  req.session.save = (callback) => {
    saved = true;
    callback();
  };
  const msalInstance = {
    getTokenCache: () => ({
      getAccountByHomeId: async () => account,
      serialize: () => 'serialized-msal-cache',
    }),
    acquireTokenSilent: async (request) => {
      silentRequest = request;
      return { accessToken: 'new-token', expiresOn };
    },
  };

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.equal(silentRequest.account, account);
  assert.deepEqual(silentRequest.scopes, ['api://client-id/opalinternaluser']);
  assert.equal(silentRequest.forceRefresh, true);
  assert.equal(req.session.securityToken.access_token, 'new-token');
  assert.equal(req.session.testExpiry, undefined);
  assert.equal(req.session.msalTokenCache, 'serialized-msal-cache');
  assert.equal(saved, true);
  assert.equal(res.statusCode, 200);
  assert.ok(Date.parse(req.session.absoluteExpiresAt) > Date.now());
  assert.deepEqual(res.body, {
    status: 'renewed',
    expiry: expiresOn.toISOString(),
    absoluteExpiry: req.session.absoluteExpiresAt,
  });
});

test('restarts the configured test expiry after a successful renewal', async () => {
  const req = createRequest({
    access_token: 'old-token',
    accountHomeId: 'account-id',
  });
  const res = createResponse();
  const msalInstance = {
    getTokenCache: () => ({
      getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }),
      serialize: () => 'serialized-msal-cache',
    }),
    acquireTokenSilent: async () => ({
      accessToken: 'new-token',
      expiresOn: new Date(Date.now() + 60 * 60 * 1000),
    }),
  };
  const beforeRenewal = Date.now();

  await ssoSilentRenew({
    req,
    res,
    msalInstance,
    clientId: 'client-id',
    testMode: true,
    expiryTimeInMilliseconds: 5 * 60 * 1000,
  });

  const expiry = Date.parse(res.body.expiry);
  assert.ok(expiry >= beforeRenewal + 5 * 60 * 1000);
  assert.ok(expiry <= Date.now() + 5 * 60 * 1000);
  assert.equal(req.session.testExpiry, res.body.expiry);
});

test('returns interaction-required when MSAL requires user interaction', async () => {
  const req = createRequest({
    access_token: 'old-token',
    accountHomeId: 'account-id',
  });
  const res = createResponse();
  const msalInstance = {
    getTokenCache: () => ({ getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }) }),
    acquireTokenSilent: async () => {
      throw new InteractionRequiredAuthError('interaction_required', 'User interaction is required');
    },
  };

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { status: 'interaction-required' });
  assert.equal(req.session.securityToken.access_token, 'old-token');
});

test('propagates unexpected renewal failures to the Express route error handler', async () => {
  const req = createRequest({
    access_token: 'old-token',
    accountHomeId: 'account-id',
  });
  const res = createResponse();
  const renewalError = new Error('network failure');
  const msalInstance = {
    getTokenCache: () => ({ getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }) }),
    acquireTokenSilent: async () => {
      throw renewalError;
    },
  };

  await assert.rejects(
    ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' }),
    (error) => error === renewalError,
  );
  assert.equal(req.session.securityToken.access_token, 'old-token');
});

test('caps renewal expiry at the original absolute session deadline', async () => {
  const req = createRequest({
    access_token: 'old-token',
    accountHomeId: 'account-id',
  });
  const res = createResponse();
  req.session.absoluteExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const expiresOn = new Date(Date.now() + 60 * 60 * 1000);
  const msalInstance = {
    getTokenCache: () => ({
      getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }),
      serialize: () => 'serialized-msal-cache',
    }),
    acquireTokenSilent: async () => {
      return { accessToken: 'new-token', expiresOn };
    },
  };

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.deepEqual(res.body, {
    status: 'renewed',
    expiry: req.session.absoluteExpiresAt,
    absoluteExpiry: req.session.absoluteExpiresAt,
  });
});

test('does not renew after the absolute session deadline', async () => {
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  req.session.absoluteExpiresAt = new Date(Date.now() - 1).toISOString();
  const res = createResponse();
  let acquireTokenSilentCalled = false;
  const msalInstance = {
    getTokenCache: () => ({ getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }) }),
    acquireTokenSilent: async () => {
      acquireTokenSilentCalled = true;
    },
  };

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.equal(acquireTokenSilentCalled, false);
  assert.deepEqual(res.body, { status: 'session-expired' });
});

test('requires interaction when the session account is missing from the cache', async (t) => {
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  const res = createResponse();
  const acquireTokenSilent = t.mock.fn();

  await ssoSilentRenew({
    req,
    res,
    clientId: 'client-id',
    msalInstance: {
      getTokenCache: () => ({ getAccountByHomeId: async () => null }),
      acquireTokenSilent,
    },
  });

  assert.deepEqual(res.body, { status: 'interaction-required' });
  assert.equal(acquireTokenSilent.mock.callCount(), 0);
});

const createRenewalClient = (acquireTokenSilent) => ({
  getTokenCache: () => ({
    getAccountByHomeId: async () => ({ homeAccountId: 'account-id' }),
    serialize: () => 'serialized-cache-fixture',
  }),
  acquireTokenSilent,
});

test('discards a renewal that finishes at the session deadline', async (t) => {
  const deadline = Date.parse('2030-01-01T00:00:00Z');
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now);
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  req.session.absoluteExpiresAt = new Date(deadline).toISOString();
  const save = t.mock.method(req.session, 'save');
  const res = createResponse();
  const msalInstance = createRenewalClient(async () => {
    now = deadline;
    return { accessToken: 'new-token', expiresOn: new Date(deadline + 60_000) };
  });

  await ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });

  assert.deepEqual(res.body, { status: 'session-expired' });
  assert.equal(req.session.securityToken.access_token, 'old-token');
  assert.equal(save.mock.callCount(), 0);
});

test('rejects an MSAL response without an expiry', async () => {
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  const res = createResponse();
  const msalInstance = createRenewalClient(async () => ({ accessToken: 'new-token', expiresOn: null }));

  await assert.rejects(
    ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' }),
    /did not return an access token expiry/,
  );
  assert.equal(req.session.securityToken.access_token, 'old-token');
  assert.equal(res.body, undefined);
});

test('does not return a successful renewal if saving the session fails', async () => {
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  const saveError = new Error('session store unavailable');
  req.session.save = (callback) => callback(saveError);
  const res = createResponse();
  const msalInstance = createRenewalClient(async () => ({
    accessToken: 'new-token',
    expiresOn: new Date(Date.now() + 60_000),
  }));

  await assert.rejects(ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' }), saveError);
  assert.equal(res.body, undefined);
});

test('does not recreate a session logged out while MSAL renewal is pending', async (t) => {
  const req = createRequest({ access_token: 'old-token', accountHomeId: 'account-id' });
  const finish = Promise.withResolvers();
  const started = Promise.withResolvers();
  const res = createResponse();
  const msalInstance = createRenewalClient(() => {
    started.resolve();
    return finish.promise;
  });
  const save = t.mock.method(req.sessionStore, 'set');
  const logoutResponse = { clearCookie: t.mock.fn(), redirect: t.mock.fn() };
  const next = t.mock.fn();
  const renewal = ssoSilentRenew({ req, res, msalInstance, clientId: 'client-id' });
  await started.promise;

  await ssoLogoutCallback(req, logoutResponse, next, 'opal-session');
  finish.resolve({ accessToken: 'new-token', expiresOn: new Date(Date.now() + 60_000) });
  await renewal;

  assert.equal(next.mock.callCount(), 0);
  assert.deepEqual(logoutResponse.clearCookie.mock.calls[0].arguments, ['opal-session']);
  assert.deepEqual(res.body, { status: 'session-expired' });
  assert.equal(save.mock.callCount(), 0);
});

test('concurrent renewals return the winning token expiry without overwriting it', async () => {
  const token = { access_token: 'old-token', accountHomeId: 'account-id' };
  const first = createRequest(token);
  const second = { ...first, session: { ...first.session } };
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const firstExpiry = new Date(Date.now() + 60_000);
  const firstResponse = createResponse();
  const secondResponse = createResponse();
  const pending = ssoSilentRenew({
    req: second,
    res: secondResponse,
    clientId: 'client-id',
    msalInstance: createRenewalClient(() => {
      started.resolve();
      return finish.promise;
    }),
  });
  await started.promise;

  await ssoSilentRenew({
    req: first,
    res: firstResponse,
    clientId: 'client-id',
    msalInstance: createRenewalClient(async () => ({ accessToken: 'winning-token', expiresOn: firstExpiry })),
  });
  finish.resolve({ accessToken: 'losing-token', expiresOn: new Date(Date.now() + 120_000) });
  await pending;

  assert.deepEqual(secondResponse.body, firstResponse.body);
  assert.equal(secondResponse.body.expiry, firstExpiry.toISOString());
  assert.equal(first.session.securityToken.access_token, 'winning-token');
});
