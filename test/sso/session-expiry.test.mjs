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

test('uses the configured maximum lifetime for a session without a deadline', () => {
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

  sessionExpiry(req, res, false, 30 * 60 * 1000, 30 * 60 * 1000, 30_000);

  assert.equal(res.statusCode, 200);
  assert.equal(Date.parse(res.body.expiry), Date.parse(res.body.absoluteExpiry));
  assert.ok(Date.parse(res.body.absoluteExpiry) >= beforeSessionExpiry + 30_000);
  assert.ok(Date.parse(res.body.absoluteExpiry) <= Date.now() + 30_000);
  assert.ok(Date.parse(res.body.absoluteExpiry) < accessTokenExpiry);
});

test('caps the access-token expiry at the absolute session deadline', () => {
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

  sessionExpiry(req, res, false, 30 * 60 * 1000, 30 * 60 * 1000);

  assert.equal(Date.parse(res.body.expiry), Date.parse(req.session.absoluteExpiresAt));
  assert.equal(res.body.absoluteExpiry, req.session.absoluteExpiresAt);
});

test('keeps the simulated expiry stable across page refreshes', () => {
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(Date.now() + 60 * 60 * 1000),
      },
    },
  };
  const firstResponse = createResponse();
  const secondResponse = createResponse();

  sessionExpiry(req, firstResponse, true, 5 * 60 * 1000, 30 * 60 * 1000);
  sessionExpiry(req, secondResponse, true, 5 * 60 * 1000, 30 * 60 * 1000);

  assert.equal(req.session.testExpiry, firstResponse.body.expiry);
  assert.equal(secondResponse.body.expiry, firstResponse.body.expiry);
});
