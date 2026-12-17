import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getUserState } from '../../dist/user-state/index.js';
import ssoAuthenticated from '../../dist/sso/sso-authenticated.js';

const createAccessToken = (expiresAt) => {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url');
  return `header.${payload}.signature`;
};

test('authenticated check rejects an expired access token', async () => {
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(Date.now() - 60_000),
      },
    },
  };
  const res = {
    headers: {},
    statusCode: undefined,
    body: undefined,
    header(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };

  await ssoAuthenticated(req, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body, false);
  assert.equal(res.headers['Cache-Control'], 'no-store, must-revalidate');
});

test('authenticated check rejects a token after the absolute session deadline', async () => {
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(Date.now() + 60 * 60 * 1000),
      },
      absoluteExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    },
  };
  const res = {
    headers: {},
    statusCode: undefined,
    body: undefined,
    header(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };

  await ssoAuthenticated(req, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body, false);
});

test('user-state handler rejects a request with an expired access token', async () => {
  const req = {
    session: {
      securityToken: {
        access_token: createAccessToken(Date.now() - 60_000),
      },
    },
  };
  const res = {
    headers: {},
    statusCode: undefined,
    header(name, value) {
      this.headers[name] = value;
      return this;
    },
    sendStatus(code) {
      this.statusCode = code;
      return this;
    },
  };

  await getUserState({
    app: {},
    opalUserServiceConfig: {},
    opalUserServiceUrl: 'http://localhost',
    req,
    res,
    userStateConfiguration: {},
    redisService: {},
  });

  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['Cache-Control'], 'no-store, must-revalidate');
});

test('authentication status accepts a valid access token before the deadline', async (t) => {
  const res = {
    header: t.mock.fn(),
    status: t.mock.fn(() => res),
    send: t.mock.fn(),
  };
  const req = {
    session: {
      securityToken: { access_token: createAccessToken(Date.now() + 60_000) },
      absoluteExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
  };

  await ssoAuthenticated(req, res);

  assert.deepEqual(
    res.status.mock.calls.map(({ arguments: args }) => args),
    [[200]],
  );
  assert.deepEqual(
    res.send.mock.calls.map(({ arguments: args }) => args),
    [[true]],
  );
});
