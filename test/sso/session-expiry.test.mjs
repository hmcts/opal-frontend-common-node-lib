import assert from 'node:assert/strict';
import { test } from 'node:test';
import sessionExpiry from '../../dist/session/session-expiry/index.js';

const createResponse = () => ({
  statusCode: undefined,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  send(body) {
    this.body = body;
    return this;
  },
});

const createAccessToken = (expiresAt) => {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url');
  return `header.${payload}.signature`;
};

test('uses the configured maximum lifetime for a session without a deadline', async () => {
  const accessTokenExpiry = Date.now() + 60 * 60 * 1000;
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(accessTokenExpiry),
      },
    },
  };
  const res = createResponse();
  const beforeSessionExpiry = Date.now();

  await sessionExpiry(req, res, false, 30 * 60 * 1000, 30 * 60 * 1000, 30_000);

  assert.equal(res.statusCode, 200);
  assert.equal(Date.parse(res.body.expiry), Date.parse(res.body.absoluteExpiry));
  assert.ok(Date.parse(res.body.absoluteExpiry) >= beforeSessionExpiry + 30_000);
  assert.ok(Date.parse(res.body.absoluteExpiry) <= Date.now() + 30_000);
  assert.ok(Date.parse(res.body.absoluteExpiry) < accessTokenExpiry);
});

test('caps the access-token expiry at the absolute session deadline', async () => {
  const accessTokenExpiry = Date.now() + 60 * 60 * 1000;
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(accessTokenExpiry),
      },
      absoluteExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
  };
  const res = createResponse();

  await sessionExpiry(req, res, false, 30 * 60 * 1000, 30 * 60 * 1000);

  assert.equal(Date.parse(res.body.expiry), Date.parse(req.session.absoluteExpiresAt));
  assert.equal(res.body.absoluteExpiry, req.session.absoluteExpiresAt);
});

test('keeps the simulated expiry stable across page refreshes', async () => {
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(Date.now() + 60 * 60 * 1000),
      },
    },
  };
  const firstResponse = createResponse();
  const secondResponse = createResponse();

  await sessionExpiry(req, firstResponse, true, 5 * 60 * 1000, 30 * 60 * 1000);
  await sessionExpiry(req, secondResponse, true, 5 * 60 * 1000, 30 * 60 * 1000);

  assert.equal(req.session.testExpiry, firstResponse.body.expiry);
  assert.equal(secondResponse.body.expiry, firstResponse.body.expiry);
});

test('returns no expiry or warning threshold for an anonymous session', async () => {
  const req = { session: {} };
  const res = createResponse();

  await sessionExpiry(req, res, false, 60_000, 30_000);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { expiry: null, absoluteExpiry: null, warningThresholdInMilliseconds: null });
  assert.equal(req.session.absoluteExpiresAt, undefined);
});

test('reports the earlier access token expiry in production and clears a simulated expiry', async () => {
  const tokenExpiry = Math.floor(Date.now() / 1000) * 1000 + 60_000;
  const absoluteExpiry = new Date(tokenExpiry + 60_000).toISOString();
  const req = {
    session: {
      securityToken: { access_token: createAccessToken(tokenExpiry) },
      testExpiry: new Date(tokenExpiry - 30_000).toISOString(),
      absoluteExpiresAt: absoluteExpiry,
    },
  };
  const res = createResponse();

  await sessionExpiry(req, res, false, 10_000, 30_000);

  assert.equal(Date.parse(res.body.expiry), tokenExpiry);
  assert.equal(res.body.absoluteExpiry, absoluteExpiry);
  assert.equal(res.body.warningThresholdInMilliseconds, 30_000);
  assert.equal(req.session.testExpiry, undefined);
});
