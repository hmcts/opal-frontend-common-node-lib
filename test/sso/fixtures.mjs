import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { acquireLoginCredentials } from '../../dist/sso/resolve-credential.js';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims) => [encode({ typ: 'JWT' }), encode(claims), randomUUID()].join('.');

// Only the HTTP boundary is simulated. Each grant is valid for one exchange.
export function identityProvider(t) {
  // Start on a whole second. MSAL rounds request time, while JWT timestamps truncate it.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 9) });
  // A GUID containing only digits would leave the casing tests unchanged.
  const casedGuid = () => 'a' + randomUUID().slice(1);
  const config = {
    clientId: casedGuid(),
    clientSecret: randomUUID(),
    tenantId: casedGuid(),
    microsoftUrl: 'https://login.microsoftonline.com/',
    now: () => Date.now(),
  };
  const authority = config.microsoftUrl + config.tenantId;
  const scope = 'api://' + config.clientId + '/opalinternaluser';
  const grants = new Map();
  const provider = {
    config,
    redirectUri: 'https://example.invalid/sso/login-callback',
    renewals: 0,
    response: undefined,
    issueGrant: true,
    scope,
    expiresIn: 3600,
    refreshIn: 600,
    claims: {},
    idClaims: {},
    clientInfo: {},
  };

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/.well-known/openid-configuration')) {
      return Response.json({
        authorization_endpoint: authority + '/oauth2/v2.0/authorize',
        token_endpoint: authority + '/oauth2/v2.0/token',
        issuer: authority + '/v2.0',
        end_session_endpoint: authority + '/oauth2/v2.0/logout',
        jwks_uri: authority + '/discovery/v2.0/keys',
      });
    }
    if (!path.endsWith('/oauth2/v2.0/token')) throw new Error('Unexpected provider request');

    const form = new URLSearchParams(options.body);
    if (!form.get('scope').split(' ').includes(scope)) throw new Error('Missing OPAL scope');
    let subject;
    if (form.get('grant_type') === 'authorization_code') {
      subject = randomUUID();
    } else {
      provider.renewals++;
      await provider.beforeResponse?.(options.signal);
      if (provider.response) return provider.response();
      const grant = form.get('refresh_token');
      subject = grants.get(grant);
      if (!grants.delete(grant)) throw new Error('Unknown or reused grant');
    }

    const now = Math.floor(Date.now() / 1000);
    const claims = {
      aud: config.clientId,
      tid: config.tenantId,
      oid: subject,
      sub: subject,
      exp: now + 3600,
      iat: now,
    };
    const grant = randomUUID();
    if (provider.issueGrant) grants.set(grant, subject);
    const tokens = {
      token_type: 'Bearer',
      scope: provider.scope,
      expires_in: provider.expiresIn,
      refresh_in: provider.refreshIn,
      client_info: encode({ uid: subject, utid: config.tenantId, ...provider.clientInfo }),
      id_token: jwt({ ...claims, iss: authority + '/v2.0', ...provider.idClaims }),
      access_token: jwt({ ...claims, ver: '2.0', scp: 'opalinternaluser', ...provider.claims }),
      ...(provider.issueGrant ? { refresh_token: grant } : {}),
    };
    provider.alterTokens?.(tokens);
    return Response.json(tokens);
  });
  return provider;
}

export async function redisClient(t, key) {
  const port = Number(process.env.OPAL_TEST_REDIS_PORT);
  if (!Number.isInteger(port) || port < 1) throw new Error('Set OPAL_TEST_REDIS_PORT to a disposable loopback Redis');
  const client = createClient({ socket: { host: '127.0.0.1', port, reconnectStrategy: false } });
  await client.connect();
  t.after(async () => {
    if (client.isOpen && key) await client.del(key);
    if (client.isOpen) client.destroy();
  });
  return client;
}

export async function login(t) {
  const provider = identityProvider(t);
  const id = randomUUID();
  const binding = { key: 'sess:' + id, origin: new URL(provider.redirectUri).origin, loginContext: randomUUID() };
  const credentials = await acquireLoginCredentials(randomUUID(), provider.redirectUri, provider.config);
  const { origin, loginContext, key } = binding;
  const redis = await redisClient(t, key);
  const session = {
    cookie: { originalMaxAge: null, httpOnly: true },
    renewal: { origin, loginContext, version: 1, credentials },
  };
  const read = async () => JSON.parse(await redis.get(key));
  const seed = async (value = session) =>
    redis.set(key, JSON.stringify(value), { expiration: { type: 'EX', value: 300 } });
  await seed();
  return { id, binding, provider, redis, read, seed, session };
}

// Hold the real SDK's HTTP request until a second client has observed the lease.
export function holdRenewal(provider) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  provider.beforeResponse = (signal) => {
    started.resolve(signal);
    return release.promise;
  };
  return { started: started.promise, release: release.resolve };
}
