import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import cookieParser from 'cookie-parser';
import express from 'express';
import { CSRFToken } from '../../dist/csrf-token/index.js';
import opalApiProxy from '../../dist/proxy/opal-api-proxy/index.js';
import { Routes } from '../../dist/routes/index.js';
import SessionStorage from '../../dist/session/session-storage/index.js';
import { acquireLoginCredentials } from '../../dist/sso/resolve-credential.js';
import { getUserState } from '../../dist/user-state/index.js';
import { identityProvider } from './fixtures.mjs';

const localFetch = globalThis.fetch;
export const authPath = '/check-login';
export const statePath = '/permissions';
export const apiPath = '/fines/save';
export const digest = (body) => `sha-512=:${createHash('sha512').update(body).digest('base64')}:`;

export const cookiesFrom = (response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

export async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

export function options(app, routesConfiguration, target, ssoEnabled = true) {
  return {
    app,
    ssoEnabled,
    routesConfiguration,
    proxyConfiguration: { opalUserServiceUrl: target },
    userStateConfiguration: { routePath: statePath, cacheKeyPrefix: 'USER_STATE_', tokenClaim: 'sub' },
    sessionConfiguration: { sessionExpiryUrl: '/expiry' },
    expiryConfiguration: { testMode: false, warningThresholdInMilliseconds: 60000 },
    ssoConfiguration: {
      authenticated: authPath,
      login: '/start',
      loginCallback: '/finish',
      logout: '/end',
      logoutCallback: '/signed-out',
    },
    opalUserServiceConfig: {
      userStateUrl: '/state',
      addUserUrl: '/users',
      updateUserUrl: '/users',
      timeoutInMilliseconds: 2000,
      retryAttempts: 3,
      retryDelayInMilliseconds: 1,
    },
  };
}

// Mirror the consumers' registration order. Seed Redis after Express issues a real signed ID and CSRF cookie.
export async function server(
  t,
  {
    sso = true,
    redisEnabled = true,
    legacy = false,
    issuedAt,
    prefix = 'sid',
    maxAge = null,
    sameSite = true,
    earlyParser = false,
    beforeRoutes,
  } = {},
) {
  const provider = identityProvider(t);
  if (issuedAt !== undefined) t.mock.timers.setTime(issuedAt);
  const frontendHostname = new URL(provider.redirectUri).origin;
  const config = { ...provider.config, frontendHostname, prefix: 'sid', internalServerErrorPath: '/error' };
  const credentials = sso
    ? await acquireLoginCredentials(randomUUID(), provider.redirectUri, config)
    : {
        accessToken: [
          randomUUID(),
          Buffer.from(JSON.stringify({ sub: randomUUID(), exp: Date.now() / 1000 + 3600 })).toString('base64url'),
          randomUUID(),
        ].join('.'),
      };
  const permissionsFor = (bearer) => 'USER_STATE_' + JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url')).sub;
  const permissionsKey = permissionsFor(credentials.accessToken);
  const cleanupKeys = new Set([permissionsKey]);
  const calls = [];
  const upstream = { status: 200 };
  const target = await listen(t, async (req, res) => {
    const call = { method: req.method, url: req.url, headers: req.headers };
    calls.push(call);
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
      upstream.onChunk?.();
    }
    call.body = Buffer.concat(chunks);
    if (req.url === '/testing-support/token/user') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ access_token: credentials.accessToken }));
      return;
    }
    if (req.url === '/state' && upstream.dropFirstLookup && calls.length === 1) {
      await upstream.dropFirstLookup();
      res.destroy();
      return;
    }
    const login = req.url === '/state' && req.headers['x-new-login'] === 'true';
    const status = (login && upstream.checkUser ? await upstream.checkUser() : undefined) ?? upstream.status;
    if (req.url === '/state' && status === 200 && redis) {
      const key = permissionsFor(req.headers.authorization);
      call.permissionsKey = key;
      cleanupKeys.add(key);
      await redis.set(key, JSON.stringify({ cache_name: key }), {
        expiration: { type: 'EX', value: 120 },
      });
    }
    const conflict = login && status === 409;
    if (conflict) res.setHeader('ETag', randomUUID());
    res.writeHead(status, {
      'content-type': 'application/json',
      'X-Opal-Session': randomUUID(),
      'X-Opal-Login': randomUUID(),
    });
    res.end(conflict ? JSON.stringify({ resourceId: randomUUID() }) : '{}');
  });
  const app = express();
  if (earlyParser) app.use(earlyParser === true ? cookieParser() : earlyParser);
  const port = Number(process.env.OPAL_TEST_REDIS_PORT);
  if (redisEnabled && (!Number.isInteger(port) || port < 1))
    throw new Error('Set OPAL_TEST_REDIS_PORT to a disposable loopback Redis');
  const secret = randomUUID();
  new SessionStorage().enableFor(app, {
    prefix,
    secret,
    maxAge,
    sameSite,
    secure: false,
    redisEnabled,
    redisConnectionString: 'redis://127.0.0.1:' + port,
  });
  const { redisClient: redis, renewalSessionStore: store } = app.locals;
  let id;
  let sessionStore;
  t.after(async () => {
    if (redis?.isOpen) {
      await redis.del([...cleanupKeys]);
      redis.destroy();
    } else if (sessionStore) {
      await new Promise((done) => sessionStore.destroy(id, done));
    }
  });
  if (redis && !redis.isReady) await once(redis, 'ready');
  new CSRFToken().enableFor(app, randomUUID(), 'csrf', true, false);
  app.use((req, res, next) => {
    id = req.sessionID;
    cleanupKeys.add('sess:' + id);
    res.on('finish', () => cleanupKeys.add('sess:' + req.sessionID));
    sessionStore = req.sessionStore;
    next();
  });
  if (beforeRoutes) app.use(beforeRoutes);
  app.get('/seed', (req, res) => {
    req.session.securityToken = { access_token: credentials.accessToken };
    if (sso && !res.hasHeader('set-cookie')) req.csrfToken({ overwrite: true });
    res.sendStatus(204);
  });
  app.get('/health', (_req, res) => res.sendStatus(200));
  const routes = options(app, sso ? config : { prefix: 'sid' }, target, sso);
  if (!sso) routes.ssoConfiguration.loginCallback = '/sso/login-callback';
  app.get('/direct', (req, res) => getUserState({ ...routes, req, res, opalUserServiceUrl: target }));
  for (const mount of ['/fines', '/files', '/rm', '/users']) app.use(mount, opalApiProxy(target, false, 2000));
  new Routes().enableFor(routes);
  app.use((_error, _req, res, _next) => res.sendStatus(500));
  const url = await listen(t, app);
  const entry = sso ? '/seed' : '/start?email=' + randomUUID();
  let start = await localFetch(url + entry, { redirect: 'manual' });
  if (!sso) {
    if (start.status !== 302) throw new Error('Stub login did not redirect');
    start = await localFetch(url + start.headers.get('location'), { redirect: 'manual' });
    if (start.status !== 302) throw new Error('Stub login callback failed');
  }
  const cookie = cookiesFrom(start);
  const sessionName = (prefix || 'connect.sid') + '=';
  const sessionCookie = (value) => value.split('; ').find((item) => item.startsWith(sessionName));
  const sid = sessionCookie(cookie);
  const readSession = async (value) => {
    const signed = sessionCookie(value);
    if (!signed) return null;
    const sessionId = cookieParser.signedCookie(decodeURIComponent(signed.slice(sessionName.length)), secret);
    return JSON.parse(await redis.get('sess:' + sessionId));
  };
  const key = 'sess:' + id;
  const read = async () => JSON.parse(await redis.get(key));
  const loginContext = randomUUID();
  if (sso && !legacy) {
    const session = await read();
    delete session.securityToken;
    session.renewal = { origin: frontendHostname, loginContext, version: 1, credentials };
    await redis.set(key, JSON.stringify(session), { expiration: { type: 'EX', value: 300 } });
  }
  const request = (path, init = {}) =>
    localFetch(url + path, { redirect: 'manual', ...init, headers: { cookie, ...init.headers } });
  const beginLogin = async (initial = cookie) => {
    const response = await request('/start', { headers: { cookie: initial } });
    const location = response.headers.get('location');
    const state = location && new URL(location, url).searchParams.get('state');
    // Cross-site form_post only carries the session cookie, without the Strict CSRF cookie.
    return { response, state, cookie: sessionCookie(cookiesFrom(response)) ?? sessionCookie(initial) ?? '' };
  };
  const finishLogin = ({ state, cookie }) => {
    const body = new URLSearchParams({ code: randomUUID() });
    if (state != null) body.set('state', state);
    return request('/finish', { method: 'POST', headers: { cookie }, body });
  };
  const save = (body, headers = {}, init = {}) =>
    request(apiPath, {
      method: 'PUT',
      body,
      ...init,
      headers: {
        'content-type': 'application/json',
        'content-digest': digest(body),
        'x-opal-login': loginContext,
        ...headers,
      },
    });
  return {
    app,
    redis,
    store,
    id,
    key,
    read,
    provider,
    credentials,
    permissionsKey,
    loginContext,
    request,
    beginLogin,
    finishLogin,
    readSession,
    save,
    calls,
    upstream,
    url,
    cookie,
    sid,
  };
}
