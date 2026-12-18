import type { AccountInfo, AuthenticationResult, JsonCache } from '@azure/msal-node';
import { Jwt } from '../utils/jwt.js';
import type { SsoConfig } from './sso-configuration.js';

export interface Credentials {
  homeAccountId: string;
  tenantId: string;
  accessToken: string;
  cache: string;
  expiresAtMs: number;
  renewAtMs: number;
}

export class CredentialError extends Error {
  constructor(
    readonly kind: 'sign-in' | 'identity-changed' | 'unavailable',
    readonly errorCode?: string,
  ) {
    super(kind);
  }
}

const OPAL_PERMISSION = 'opalinternaluser';
const GUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function opalScope(clientId: string): string {
  return `api://${clientId}/${OPAL_PERMISSION}`;
}

export function checkTenant(tenantId: unknown, expected: string): void {
  if (typeof tenantId !== 'string' || !GUID.test(tenantId)) throw new CredentialError('sign-in');
  if (tenantId.toLowerCase() !== expected.toLowerCase()) throw new CredentialError('identity-changed');
}

// Compare only the tenant GUID case-insensitively. MSAL still needs the exact cache key for rotation.
function normaliseHomeTenant(homeAccountId: string): string {
  const start = homeAccountId.lastIndexOf('.') + 1;
  const tenant = homeAccountId.slice(start);
  return start && GUID.test(tenant) ? homeAccountId.slice(0, start) + tenant.toLowerCase() : homeAccountId;
}

export function checkCachedAccount(
  account: AccountInfo | null,
  cache: string,
  config: SsoConfig,
  previous?: Credentials,
): asserts account is AccountInfo {
  if (
    typeof account?.homeAccountId !== 'string' ||
    !account.homeAccountId ||
    typeof account.environment !== 'string' ||
    !account.environment.trim()
  ) {
    throw new CredentialError('sign-in');
  }
  checkTenant(account.tenantId, config.tenantId);
  if (previous && normaliseHomeTenant(previous.homeAccountId) !== normaliseHomeTenant(account.homeAccountId)) {
    throw new CredentialError('identity-changed');
  }
  if (!hasGrant(cache, account, config.clientId)) throw new CredentialError('sign-in');
}

// A successful code exchange can still lack a refresh grant. Only MSAL redeems it.
function hasGrant(snapshot: string, account: AccountInfo, clientId: string): boolean {
  try {
    const cache: JsonCache = JSON.parse(snapshot);
    return Object.values(cache.RefreshToken).some(
      (grant) =>
        grant.credential_type === 'RefreshToken' &&
        grant.home_account_id === account.homeAccountId &&
        grant.environment === account.environment &&
        grant.client_id === clientId &&
        typeof grant.secret === 'string' &&
        grant.secret.trim().length > 0,
    );
  } catch {
    return false;
  }
}

export function readOpalClaims(token: string, config: SsoConfig): { sub: string; exp: number } {
  // Check the compact JWT shape here. The API verifies the signature.
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new CredentialError('sign-in');

  let payload: Record<string, unknown>;
  try {
    payload = Jwt.parseJwt(token) ?? {};
  } catch {
    // Never expose token fragments from the parser.
    throw new CredentialError('sign-in');
  }

  // MSAL can echo the requested scopes when the provider omits scope from its response.
  const { sub, exp, tid, aud, scp, ver } = payload;
  const audience = typeof aud === 'string' && aud.toLowerCase();
  const appId = config.clientId.toLowerCase();
  const forOpal = audience === appId || (ver === '1.0' && audience === `api://${appId}`);
  if (
    !forOpal ||
    typeof scp !== 'string' ||
    !scp.split(' ').includes(OPAL_PERMISSION) ||
    typeof sub !== 'string' ||
    !sub ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp)
  ) {
    throw new CredentialError('sign-in');
  }
  if (tid !== undefined) checkTenant(tid, config.tenantId);
  return { sub, exp };
}

export type LifetimePolicy = 'require-valid' | 'retain-grant';

export function captureCredentials(
  result: AuthenticationResult,
  cache: string,
  config: SsoConfig,
  previous?: Credentials,
  lifetime: LifetimePolicy = 'require-valid',
): Credentials {
  const { account, accessToken, expiresOn, refreshOn, scopes, tenantId } = result;
  const expectedScope = opalScope(config.clientId.toLowerCase());
  const hasOpalScope = scopes.some(
    (scope) => scope.endsWith(`/${OPAL_PERMISSION}`) && scope.toLowerCase() === expectedScope,
  );
  if (!account || !hasOpalScope) {
    throw new CredentialError('sign-in');
  }
  checkTenant(tenantId, config.tenantId);
  const { sub, exp } = readOpalClaims(accessToken, config);
  if (previous && readOpalClaims(previous.accessToken, config).sub !== sub) {
    throw new CredentialError('identity-changed');
  }
  checkCachedAccount(account, cache, config, previous);
  const now = config.now();
  const msalExpiry = expiresOn?.getTime() ?? 0;
  const expiresAtMs = Math.min(msalExpiry, exp * 1000);
  // MSAL rounds the request time to seconds, so a zero lifetime can appear up to 500 ms ahead.
  const usable = expiresAtMs > now && msalExpiry > Math.round(now / 1000) * 1000;
  // The Redis owner checks lifetime again before publishing a validated rotation.
  if (!usable && (!previous || lifetime === 'require-valid')) throw new CredentialError('sign-in');
  return {
    homeAccountId: account.homeAccountId,
    tenantId,
    accessToken,
    cache,
    expiresAtMs,
    renewAtMs: Math.min(expiresAtMs - 300_000, refreshOn?.getTime() ?? Infinity),
  };
}
