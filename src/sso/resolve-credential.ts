import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { AuthError, InteractionRequiredAuthError, type AuthenticationResult, type TokenCache } from '@azure/msal-node';
import {
  bounded,
  loadedSessionKey,
  matches,
  validLogin,
  type Binding,
  type Completion,
  type RedisCredentialStore,
  type RenewableLogin,
} from './cache/redis-credential-store.js';
import createClient, { type SsoConfig } from './sso-configuration.js';
import {
  captureCredentials,
  checkCachedAccount,
  checkTenant,
  CredentialError,
  type Credentials,
  type LifetimePolicy,
  opalScope,
  readOpalClaims,
} from './msal-cache.js';

class TemporaryFailure extends CredentialError {
  constructor(readonly retryMs: number) {
    super('unavailable');
  }
}

async function acquire(request: Promise<AuthenticationResult>, cache?: TokenCache): Promise<AuthenticationResult> {
  try {
    const result = await request;
    if (result?.accessToken) return result;
  } catch (error) {
    if (
      error instanceof InteractionRequiredAuthError ||
      (error instanceof AuthError && (error.errorCode === 'invalid_grant' || error.errorCode === 'access_denied'))
    ) {
      throw new CredentialError('sign-in', error.errorCode);
    }
    // MSAL can fail while merging a malformed tenant profile. Only require sign-in if the cache became unreadable.
    if (cache && error instanceof TypeError) {
      const accounts = await cache.getAllAccounts().catch(() => null);
      if (!accounts?.length) throw new CredentialError('sign-in');
    }
  }
  // A gateway response without OAuth fields can also yield an empty MSAL result.
  throw new TemporaryFailure(retryDelayMs(cache));
}

function retryDelayMs(cache?: TokenCache): number {
  // This fresh MSAL instance has only one exchange. Keep just the SDK's remaining throttle delay.
  for (const entry of Object.values(cache?.getKVStore() ?? {})) {
    if (entry && typeof entry === 'object' && 'throttleTime' in entry && typeof entry.throttleTime === 'number') {
      const delay = entry.throttleTime - Date.now();
      if (delay > 0) return delay;
    }
  }
  return 1000;
}

export async function acquireLoginCredentials(
  code: string,
  redirectUri: string,
  config: SsoConfig,
): Promise<Credentials> {
  const { clientId, clientSecret, tenantId, microsoftUrl } = config;
  const client = createClient(clientId, clientSecret, tenantId, microsoftUrl);
  const result = await acquire(client.acquireTokenByCode({ code, redirectUri, scopes: [opalScope(clientId)] }));
  if (!result.idTokenClaims) throw new CredentialError('sign-in');
  return captureCredentials(result, client.getTokenCache().serialize(), config);
}

export async function renewCredentials(
  previous: Credentials,
  config: SsoConfig,
  lifetime: LifetimePolicy = 'require-valid',
): Promise<Credentials> {
  const { clientId, clientSecret, tenantId, microsoftUrl } = config;
  checkTenant(previous.tenantId, tenantId);
  // The previous JWT may be expired, but it must still identify a valid OPAL subject before we spend its grant.
  readOpalClaims(previous.accessToken, config);
  if (config.now() < previous.renewAtMs) return previous;

  const client = createClient(clientId, clientSecret, tenantId, microsoftUrl);
  const cache = client.getTokenCache();
  let account;
  try {
    cache.deserialize(previous.cache);
    account = await cache.getAccountByHomeId(previous.homeAccountId);
  } catch {
    throw new CredentialError('sign-in');
  }
  checkCachedAccount(account, previous.cache, config, previous);
  // At refreshOn an ordinary silent call can hide an interaction challenge behind the old bearer.
  const result = await acquire(
    client.acquireTokenSilent({ account, scopes: [opalScope(clientId)], forceRefresh: true }),
    cache,
  );
  return captureCredentials(result, cache.serialize(), config, previous, lifetime);
}

interface RenewalDependencies extends SsoConfig {
  store: RedisCredentialStore;
}

type Resolution =
  { kind: 'ready'; bearer: string; expiresAtMs: number } | { kind: 'sign-in' | 'identity-changed' | 'unavailable' };

// MSAL rounds the request time after account lookup. A zero lifetime can appear up to 500 ms ahead.
export function hasLifetime(expiresAtMs: number, now: number): boolean {
  return expiresAtMs > Math.max(now, Math.round(now / 1000) * 1000);
}

function ready(credentials: Credentials, deps: SsoConfig): Resolution {
  checkTenant(credentials.tenantId, deps.tenantId);
  const { exp } = readOpalClaims(credentials.accessToken, deps);
  const expiresAtMs = Math.min(credentials.expiresAtMs, exp * 1000);
  if (!hasLifetime(expiresAtMs, deps.now())) return { kind: 'unavailable' };
  return { kind: 'ready', bearer: credentials.accessToken, expiresAtMs };
}

async function renew(
  binding: Binding,
  deps: RenewalDependencies,
  claimed: RenewableLogin,
  deadline: number,
): Promise<Resolution> {
  let outcome: Completion;
  try {
    const credentials = await bounded(renewCredentials(claimed.credentials, deps, 'retain-grant'), deadline);
    // Keep the rotated grant but mark an unusable bearer expired for every pod, even one with a slower clock.
    if (!hasLifetime(credentials.expiresAtMs, deps.now())) {
      credentials.expiresAtMs = 0;
      credentials.renewAtMs = 0;
    }
    outcome = { kind: 'renewed', credentials };
  } catch (error) {
    if (!(error instanceof CredentialError)) throw error;
    outcome =
      error.kind === 'unavailable'
        ? { kind: 'unavailable', retryMs: error instanceof TemporaryFailure ? error.retryMs : 1000 }
        : { kind: error.kind };
  }
  if (performance.now() >= deadline) return { kind: 'unavailable' };
  if (!(await deps.store.complete(binding, claimed, outcome, deadline))) return { kind: 'sign-in' };
  return outcome.kind === 'renewed' ? ready(outcome.credentials, deps) : { kind: outcome.kind };
}

function checkLogin(login: RenewableLogin | undefined, binding: Binding): asserts login is RenewableLogin {
  if (!matches(login, binding) || !validLogin(login)) throw new CredentialError('sign-in');
}

async function resolveLiveCredential(
  binding: Binding,
  deps: RenewalDependencies,
  deadline: number,
  observedVersion?: number,
): Promise<Resolution> {
  const owner = randomUUID();
  let conflicts = 0;
  while (performance.now() < deadline) {
    const snapshot = await deps.store.read(binding.key, deadline);
    const login = snapshot.session?.renewal;
    checkLogin(login, binding);
    observedVersion ??= login.version;
    if ((login.retryAtMs ?? 0) > snapshot.now) return { kind: 'unavailable' };
    const lock = login.renewalLock;
    if (lock && lock.expiresAt > snapshot.now) {
      if (lock.owner === owner) return renew(binding, deps, login, deadline);
      await wait(Math.min(75, deadline - performance.now()));
      continue;
    }
    // Share a short-lived winner only after checking for a subsequent attempt or backoff.
    if (login.version > observedVersion || deps.now() < login.credentials.renewAtMs)
      return ready(login.credentials, deps);
    if (!(await deps.store.claim(binding, snapshot, owner)) && ++conflicts >= 3) break;
    // Recheck the live login and lease after claiming, before contacting MSAL.
  }
  return { kind: 'unavailable' };
}

export async function resolveCredential(
  binding: Binding,
  deps: RenewalDependencies,
  initial?: RenewableLogin,
  requireLiveRead = false,
): Promise<Resolution> {
  const deadline = performance.now() + 10_000;
  try {
    if (!binding.key) return { kind: 'sign-in' };
    // Only a read from this exact session can skip Redis. Copies without provenance use live state.
    let observedVersion: number | undefined;
    if (initial?.[loadedSessionKey] === binding.key) {
      checkLogin(initial, binding);
      // A write must read Redis, but still remembers the version seen before its body arrived.
      if (
        !requireLiveRead &&
        !initial.renewalLock &&
        initial.retryAtMs === undefined &&
        deps.now() < initial.credentials.renewAtMs
      )
        return ready(initial.credentials, deps);
      observedVersion = initial.version;
    }
    return await resolveLiveCredential(binding, deps, deadline, observedVersion);
  } catch (error) {
    if (error instanceof CredentialError) return { kind: error.kind };
  }
  return { kind: 'unavailable' };
}
