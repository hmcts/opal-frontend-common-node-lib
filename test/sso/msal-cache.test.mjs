import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import createClient from '../../dist/sso/sso-configuration.js';
import { captureCredentials } from '../../dist/sso/msal-cache.js';
import { acquireLoginCredentials, renewCredentials } from '../../dist/sso/resolve-credential.js';
import { identityProvider } from './fixtures.mjs';

const twoHours = 7_200_000;
const login = (provider) => acquireLoginCredentials(randomUUID(), provider.redirectUri, provider.config);
const failsWith = (kind) => (error) => error.kind === kind;
const clientFor = ({ clientId, clientSecret, tenantId, microsoftUrl }) =>
  createClient(clientId, clientSecret, tenantId, microsoftUrl);

test('MSAL includes offline access with the existing user.read redirect', async (t) => {
  const { config, redirectUri } = identityProvider(t);
  const url = new URL(await clientFor(config).getAuthCodeUrl({ scopes: ['user.read'], redirectUri }));
  assert.ok(url.searchParams.get('scope').split(' ').includes('offline_access'));
});

test('a warm request and two new clients use the current grant at two and four hours', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  const warm = await renewCredentials(first, provider.config);
  const counts = [provider.renewals];
  assert.ok(warm.accessToken === first.accessToken);
  t.mock.timers.tick(twoHours);
  const second = await renewCredentials(warm, provider.config);
  counts.push(provider.renewals);
  t.mock.timers.tick(twoHours);
  const third = await renewCredentials(second, provider.config);
  counts.push(provider.renewals);
  assert.deepEqual(counts, [0, 1, 2]);
  assert.ok(second.cache !== first.cache && third.cache !== second.cache);
  assert.ok(third.accessToken !== second.accessToken && third.homeAccountId === first.homeAccountId);
});

test('a warm credential belongs to the application that acquired it', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  const saved = JSON.parse(JSON.stringify(first));
  const otherApp = { ...provider.config, clientId: randomUUID() };
  await assert.rejects(renewCredentials(saved, otherApp), failsWith('sign-in'));
  const sameApp = { ...provider.config, clientId: provider.config.clientId.toUpperCase() };
  const warm = await renewCredentials(saved, sameApp);
  assert.ok(warm.accessToken === first.accessToken);
  assert.equal(provider.renewals, 0);
});

test('parallel accounts renew independently and never share a snapshot', async (t) => {
  const provider = identityProvider(t);
  const initial = await Promise.all([login(provider), login(provider)]);
  t.mock.timers.tick(twoHours);
  const renewed = await Promise.all(initial.map((previous) => renewCredentials(previous, provider.config)));
  assert.equal(provider.renewals, 2);
  for (const [i, current] of renewed.entries()) {
    assert.ok(current.homeAccountId === initial[i].homeAccountId);
    assert.ok(!current.cache.includes(initial[1 - i].homeAccountId));
  }
});

test('a due early renewal surfaces the interaction challenge that ordinary silent acquisition hides', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  assert.equal(first.renewAtMs, Date.now() + provider.refreshIn * 1000);
  t.mock.timers.tick(660_000);
  provider.response = () => Response.json({ error: 'interaction_required' }, { status: 400 });

  const ordinary = clientFor(provider.config);
  ordinary.getTokenCache().deserialize(first.cache);
  const account = await ordinary.getTokenCache().getAccountByHomeId(first.homeAccountId);
  const result = await ordinary.acquireTokenSilent({
    account,
    scopes: ['api://' + provider.config.clientId + '/opalinternaluser'],
  });
  assert.ok(result.accessToken === first.accessToken);
  await assert.rejects(
    renewCredentials(first, provider.config),
    (error) => error.kind === 'sign-in' && error.errorCode === 'interaction_required',
  );
  assert.equal(provider.renewals, 2);
});

test('a three-minute token is reused until halfway through its lifetime', async (t) => {
  const provider = identityProvider(t);
  provider.expiresIn = 180;
  let current = await login(provider);
  assert.equal(current.renewAtMs, Date.now() + 90_000);
  for (let i = 0; i < 3; i++) current = await renewCredentials(current, provider.config);
  assert.equal(provider.renewals, 0);

  t.mock.timers.tick(90_000);
  current = await renewCredentials(current, provider.config);
  await renewCredentials(current, provider.config);
  assert.equal(provider.renewals, 1);
});

test('the earlier JWT expiry sets the five-minute renewal boundary', async (t) => {
  const provider = identityProvider(t);
  t.mock.timers.tick(500);
  const expiry = Math.floor(Date.now() / 1000) + 900;
  provider.claims.exp = expiry;
  provider.refreshIn = 1200;
  const first = await login(provider);
  assert.equal(first.expiresAtMs, expiry * 1000);
  assert.equal(first.renewAtMs, expiry * 1000 - 300_000);
});

test('MSAL expiry limits a longer JWT lifetime when there is no refresh hint', async (t) => {
  const provider = identityProvider(t);
  const now = Math.floor(Date.now() / 1000);
  provider.claims.exp = now + 7200;
  provider.refreshIn = undefined;
  const first = await login(provider);
  assert.equal(first.expiresAtMs, (now + 3600) * 1000);
  assert.equal(first.renewAtMs, (now + 3300) * 1000);
});

for (const [lifetime, offset] of [
  [0, 499],
  [0, 500],
  [0, 999],
  [undefined, 500],
]) {
  test(`login rejects expires_in=${lifetime} at ${offset} ms into the second`, async (t) => {
    const provider = identityProvider(t);
    t.mock.timers.tick(offset);
    provider.expiresIn = lifetime;
    await assert.rejects(login(provider), failsWith('sign-in'));
  });
}

test('missing refresh grant cannot establish a renewable login', async (t) => {
  const provider = identityProvider(t);
  provider.issueGrant = false;
  await assert.rejects(login(provider), failsWith('sign-in'));
});

test('a whitespace-only grant cannot establish a renewable login', async (t) => {
  const provider = identityProvider(t);
  provider.alterTokens = (tokens) => {
    tokens.refresh_token = ' \t ';
  };
  await assert.rejects(login(provider), failsWith('sign-in'));
});

test('a whitespace-only grant in a restored cache is rejected before exchange', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  const snapshot = JSON.parse(first.cache);
  Object.values(snapshot.RefreshToken)[0].secret = ' \t ';
  t.mock.timers.tick(twoHours);
  const restored = { ...first, cache: JSON.stringify(snapshot) };
  await assert.rejects(renewCredentials(restored, provider.config), failsWith('sign-in'));
  assert.equal(provider.renewals, 0);
});

test('login requires a matching account, refresh grant, cloud, client and OPAL scope', async (t) => {
  const { config, redirectUri } = identityProvider(t);
  const client = clientFor(config);
  const result = await client.acquireTokenByCode({
    code: randomUUID(),
    redirectUri,
    scopes: ['api://' + config.clientId + '/opalinternaluser'],
  });
  const cache = client.getTokenCache().serialize();
  assert.throws(() => captureCredentials(result, '{', config), failsWith('sign-in'));
  assert.throws(
    () => captureCredentials({ ...result, accessToken: randomUUID() }, cache, config),
    failsWith('sign-in'),
  );
  const otherTenant = { ...result.account, tenantId: randomUUID() };
  assert.throws(
    () => captureCredentials({ ...result, account: otherTenant }, cache, config),
    failsWith('identity-changed'),
  );
  for (const change of [{ account: null }, { scopes: ['user.read'] }, { expiresOn: new Date(0) }]) {
    assert.throws(() => captureCredentials({ ...result, ...change }, cache, config), failsWith('sign-in'));
  }
  for (const change of [
    { home_account_id: randomUUID() },
    { environment: randomUUID() },
    { client_id: randomUUID() },
    { secret: '' },
  ]) {
    const altered = JSON.parse(cache);
    Object.assign(Object.values(altered.RefreshToken)[0], change);
    assert.throws(() => captureCredentials(result, JSON.stringify(altered), config), failsWith('sign-in'));
  }
});

test('the application GUID in the returned scope is case-insensitive on login and renewal', async (t) => {
  const provider = identityProvider(t);
  provider.scope = 'api://' + provider.config.clientId.toUpperCase() + '/opalinternaluser';
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  const renewed = await renewCredentials(first, provider.config);
  assert.ok(renewed.accessToken !== first.accessToken);
  assert.equal(provider.renewals, 1);
});

test('the returned scope must still name the OPAL application and exact permission', async (t) => {
  const provider = identityProvider(t);
  provider.scope = 'api://' + randomUUID() + '/opalinternaluser';
  await assert.rejects(login(provider), failsWith('sign-in'));
  provider.scope = 'api://' + provider.config.clientId + '/OpalInternalUser';
  await assert.rejects(login(provider), failsWith('sign-in'));
});

test('omitted response scope accepts OPAL delegated tokens for v1 and v2', async (t) => {
  const provider = identityProvider(t);
  provider.scope = undefined;
  provider.claims = { ver: '1.0', aud: 'api://' + provider.config.clientId, scp: 'other opalinternaluser' };
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  provider.claims = { ver: '2.0', aud: provider.config.clientId.toUpperCase() };
  const second = await renewCredentials(first, provider.config);
  assert.ok(second.accessToken !== first.accessToken);
  assert.equal(provider.renewals, 1);
});

for (const [reason, claims] of [
  ['a foreign audience', { aud: randomUUID() }],
  ['a missing audience', { aud: undefined }],
  ['a different delegated permission', { scp: 'User.Read opalinternaluser.extra' }],
  ['a missing delegated permission', { scp: undefined }],
]) {
  test('omitted response scope rejects ' + reason + ' on login and renewal', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    provider.scope = undefined;
    provider.claims = claims;
    t.mock.timers.tick(twoHours);
    await assert.rejects(login(provider), failsWith('sign-in'));
    await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
  });
}

test('a matching response scope cannot override a v2 token with a URI audience', async (t) => {
  const provider = identityProvider(t);
  provider.claims.aud = 'api://' + provider.config.clientId;
  await assert.rejects(login(provider), failsWith('sign-in'));
});

for (const [name, alter] of [
  ['truncated', ([header, payload]) => [header, payload]],
  ['empty header', ([, payload, signature]) => ['', payload, signature]],
  ['empty signature', ([header, payload]) => [header, payload, '']],
  ['extra segment', (parts) => [...parts, 'extra']],
  ['unreadable payload', ([header, , signature]) => [header, randomUUID(), signature]],
  ['null payload', ([header, , signature]) => [header, Buffer.from('null').toString('base64url'), signature]],
]) {
  test('malformed access JWT (' + name + ') is rejected on login and renewal', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    provider.alterTokens = (tokens) => {
      tokens.access_token = alter(tokens.access_token.split('.')).join('.');
    };
    t.mock.timers.tick(twoHours);
    await assert.rejects(login(provider), failsWith('sign-in'));
    await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
  });
}

test('an expired access JWT cannot establish a session despite a valid MSAL lifetime', async (t) => {
  const provider = identityProvider(t);
  provider.claims.exp = 1;
  await assert.rejects(login(provider), failsWith('sign-in'));
});

for (const tid of [undefined, null, 42, '', '  ', 'invalid']) {
  test('a malformed ID token tenant (' + JSON.stringify(tid) + ') requires sign-in', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    provider.idClaims.tid = tid;
    t.mock.timers.tick(twoHours);
    await assert.rejects(login(provider), failsWith('sign-in'));
    await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
  });
}

test('a malformed saved tenant blocks reuse and renewal without a provider call', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  const damaged = { ...first, tenantId: 42 };
  await assert.rejects(renewCredentials(damaged, provider.config), failsWith('sign-in'));
  t.mock.timers.tick(twoHours);
  await assert.rejects(renewCredentials(damaged, provider.config), failsWith('sign-in'));
  assert.equal(provider.renewals, 0);
});

test('a warm access token with a malformed tenant is unusable even with valid session metadata', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  const parts = first.accessToken.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  parts[1] = Buffer.from(JSON.stringify({ ...claims, tid: 'invalid' })).toString('base64url');
  const saved = { ...first, accessToken: parts.join('.') };
  await assert.rejects(renewCredentials(saved, provider.config), failsWith('sign-in'));
  assert.equal(provider.renewals, 0);
});

test('the validated ID token supplies the tenant when the access token omits it', async (t) => {
  const provider = identityProvider(t);
  provider.claims.tid = undefined;
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  const second = await renewCredentials(first, provider.config);
  assert.ok(second.tenantId === provider.config.tenantId);
});

test('a malformed access token tenant cannot establish an identity change', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  provider.claims.tid = 'invalid';
  t.mock.timers.tick(twoHours);
  await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
});

test('an SDK type error with a readable account is temporary', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  provider.scope = 42;
  await assert.rejects(renewCredentials(first, provider.config), failsWith('unavailable'));
});

test('MSAL can restore an opaque home account ID without a tenant suffix', async (t) => {
  const provider = identityProvider(t);
  provider.alterTokens = (tokens) => {
    delete tokens.client_info;
  };
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  const second = await renewCredentials(first, provider.config);
  assert.ok(first.homeAccountId === second.homeAccountId);
  assert.equal(provider.renewals, 1);
});

test('an empty provider response leaves the restored account available for retry', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  provider.response = () => Response.json(null, { status: 503 });
  await assert.rejects(renewCredentials(first, provider.config), failsWith('unavailable'));
  provider.response = undefined;
  const second = await renewCredentials(first, provider.config);
  assert.ok(second.accessToken !== first.accessToken);
});

test('tenant GUID casing is immaterial, a different tenant is blocked before acquisition', async (t) => {
  const provider = identityProvider(t);
  const config = { ...provider.config, tenantId: provider.config.tenantId.toUpperCase() };
  provider.claims.tid = config.tenantId;
  const first = await login({ ...provider, config });
  t.mock.timers.tick(twoHours);
  await assert.rejects(renewCredentials(first, { ...config, tenantId: randomUUID() }), failsWith('identity-changed'));
  assert.equal(provider.renewals, 0);
  const second = await renewCredentials(first, config);
  assert.ok(first.homeAccountId === second.homeAccountId);
});

test('a casing-only change to the home tenant requires sign-in when MSAL skips rotation', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  provider.clientInfo.utid = provider.config.tenantId.toUpperCase();
  t.mock.timers.tick(twoHours);
  await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
  assert.equal(provider.renewals, 1);
});

test('a home tenant casing change cannot hide a different access token subject', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  provider.clientInfo.utid = provider.config.tenantId.toUpperCase();
  provider.claims.sub = randomUUID();
  t.mock.timers.tick(twoHours);
  await assert.rejects(renewCredentials(first, provider.config), failsWith('identity-changed'));
});

for (const field of ['uid', 'utid']) {
  test('a different home account ' + field + ' is an identity change', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    provider.clientInfo[field] = randomUUID();
    t.mock.timers.tick(twoHours);
    await assert.rejects(renewCredentials(first, provider.config), failsWith('identity-changed'));
  });
}

for (const claim of ['sub', 'tid']) {
  test('a changed access token ' + claim + ' cannot replace the original identity', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    provider.claims[claim] = randomUUID();
    t.mock.timers.tick(twoHours);
    await assert.rejects(renewCredentials(first, provider.config), failsWith('identity-changed'));
  });
}

for (const environment of [undefined, null, '', '  ']) {
  test('an unusable cached cloud (' + JSON.stringify(environment) + ') blocks the exchange', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    const snapshot = JSON.parse(first.cache);
    Object.values(snapshot.Account)[0].environment = environment;
    Object.values(snapshot.RefreshToken)[0].environment = environment;
    t.mock.timers.tick(twoHours);
    const restored = { ...first, cache: JSON.stringify(snapshot) };
    await assert.rejects(renewCredentials(restored, provider.config), failsWith('sign-in'));
    assert.equal(provider.renewals, 0);
  });
}

test('unreadable snapshots and missing accounts require sign-in without leaking cache data', async (t) => {
  const provider = identityProvider(t);
  const first = await login(provider);
  t.mock.timers.tick(twoHours);
  const marker = randomUUID();
  const emptyGrant = JSON.parse(first.cache);
  Object.values(emptyGrant.RefreshToken)[0].secret = '';
  for (const cache of [marker + '{', '{}', JSON.stringify(emptyGrant)]) {
    await assert.rejects(
      renewCredentials({ ...first, cache }, provider.config),
      (error) => error.kind === 'sign-in' && !error.cause && !error.stack.includes(marker),
    );
  }
  assert.equal(provider.renewals, 0);
});

for (const code of ['invalid_grant', 'access_denied']) {
  test(code + ' requires interactive sign-in', async (t) => {
    const provider = identityProvider(t);
    const first = await login(provider);
    t.mock.timers.tick(twoHours);
    provider.response = () => Response.json({ error: code }, { status: 400 });
    await assert.rejects(renewCredentials(first, provider.config), failsWith('sign-in'));
  });
}

for (const status of [429, 503]) {
  test('a generic ' + status + ' preserves the prior grant for a deliberate retry', async (t) => {
    const provider = identityProvider(t);
    const first = Object.freeze(await login(provider));
    t.mock.timers.tick(twoHours);
    provider.response = () => Response.json({}, { status });
    await assert.rejects(renewCredentials(first, provider.config), failsWith('unavailable'));
    provider.response = undefined;
    const renewed = await renewCredentials(first, provider.config);
    assert.ok(renewed.cache !== first.cache);
  });
}
