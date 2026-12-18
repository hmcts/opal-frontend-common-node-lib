import type { JsonCache } from '@azure/msal-node';
import type { SessionData } from 'express-session';
import type { RedisClientType } from 'redis';
import type { Credentials } from '../msal-cache.js';

export interface Binding {
  key: string;
  origin: string;
  loginContext: string;
}

// Set only by the Express loader. Symbols are never included in the Redis JSON.
export const loadedSessionKey = Symbol('loaded session key');

export interface RenewableLogin extends Pick<Binding, 'origin' | 'loginContext'> {
  readonly [loadedSessionKey]?: string;
  version: number;
  credentials: Credentials;
  renewalLock?: { owner: string; expiresAt: number };
  retryAtMs?: number;
}

export type Completion =
  | { kind: 'renewed'; credentials: Credentials }
  | { kind: 'unavailable'; retryMs: number }
  | { kind: 'sign-in' | 'identity-changed' };

interface PendingLogin {
  cookie: SessionData['cookie'];
  loginAttempt: NonNullable<SessionData['loginAttempt']>;
}

type Update = 'save' | 'delete' | 'retire' | PendingLogin | { ttl: number; ttlOnly?: boolean };

interface Snapshot {
  key: string;
  raw: string;
  session: SessionData | null;
  now: number;
  deadline: number;
  redisDeadline: number;
}

// Check the serialised containers before bearer reuse. MSAL still owns the account and grant contents.
function readableCache(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const record = (entry: unknown) => !!entry && typeof entry === 'object' && !Array.isArray(entry);
  try {
    const { Account, RefreshToken, IdToken = {}, AccessToken = {}, AppMetadata = {} }: JsonCache = JSON.parse(value);
    for (const section of [Account, RefreshToken, IdToken, AccessToken, AppMetadata]) {
      if (!record(section) || !Object.values(section).every((entry) => record(entry) && Object.keys(entry).length > 0))
        return false;
    }
    if (!Object.keys(Account).length || !Object.keys(RefreshToken).length) return false;
    // MSAL serialises each tenant profile as another JSON string inside the account.
    return Object.values(Account).every(
      ({ tenantProfiles }) =>
        tenantProfiles === undefined ||
        (Array.isArray(tenantProfiles) &&
          tenantProfiles.every((profile) => typeof profile === 'string' && record(JSON.parse(profile)))),
    );
  } catch {
    return false;
  }
}

// Redis holds JSON from other processes. Check the coordination metadata before making a claim.
export function validLogin(login: RenewableLogin): boolean {
  const { credentials, version, renewalLock: lock, retryAtMs } = login;
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  return (
    text(login.loginContext) &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    !!credentials &&
    readableCache(credentials.cache) &&
    text(credentials.homeAccountId) &&
    text(credentials.tenantId) &&
    text(credentials.accessToken) &&
    Number.isFinite(credentials.expiresAtMs) &&
    Number.isFinite(credentials.renewAtMs) &&
    credentials.renewAtMs <= credentials.expiresAtMs &&
    (retryAtMs === undefined || Number.isSafeInteger(retryAtMs)) &&
    (lock === undefined || (!!lock && text(lock.owner) && Number.isSafeInteger(lock.expiresAt)))
  );
}

export function matches(login: RenewableLogin | undefined, binding: Binding): login is RenewableLogin {
  return (
    !!login &&
    !!binding.origin &&
    !!binding.loginContext &&
    login.origin === binding.origin &&
    login.loginContext === binding.loginContext
  );
}

// Local budgets use a monotonic clock. Only Redis time is shared between pods.
export function storeDeadline(): number {
  return performance.now() + 2000;
}

export async function bounded<T>(work: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Operation timed out')), Math.ceil(remaining));
      }),
    ]);
    if (performance.now() >= deadline) throw new Error('Operation timed out');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

const clock = `
  local t = redis.call('TIME')
  local now = t[1] * 1000 + math.floor(t[2] / 1000)
`;
const readSession = clock + `return {redis.call('GET', KEYS[1]) or '', now}`;

// Compare the exact JSON validated in Node, including owner, version and login.
// Lua never decodes the session, so empty arrays and MSAL's opaque cache survive intact.
const compareAndSet =
  clock +
  `
  if now >= tonumber(ARGV[1]) then return -1 end
  if ARGV[2] == '' then
    return redis.call('SET', KEYS[1], ARGV[3], 'NX', 'EX', ARGV[4]) and 1 or 0
  end
  if redis.call('GET', KEYS[1]) ~= ARGV[2] then return 0 end
  if ARGV[3] == '' then
    if ARGV[4] ~= '' then return redis.call('EXPIRE', KEYS[1], ARGV[4]) end
    return redis.call('DEL', KEYS[1])
  end
  if ARGV[4] ~= '' then
    return redis.call('SET', KEYS[1], ARGV[3], 'XX', 'EX', ARGV[4]) and 1 or 0
  end
  if not redis.call('SET', KEYS[1], ARGV[3], 'XX', 'KEEPTTL') then return 0 end
  if ARGV[5] then
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl < 0 or now + ttl > tonumber(ARGV[5]) then
      return redis.call('PEXPIREAT', KEYS[1], ARGV[5])
    end
  end
  return 1
`;

// Keep the old SID retired for the full TTL. An in-flight request may still be waiting
// to read it after the new cookies have been sent. Express replaces absent sessions.
export const retirementSeconds = 5;
const retired = { loginRetired: true };
const retiredJson = JSON.stringify(retired);

export class RedisCredentialStore {
  constructor(private readonly client: Pick<RedisClientType, 'eval'>) {}

  private async write(
    snapshot: Snapshot,
    value: SessionData | PendingLogin | typeof retired | null,
    until = Infinity,
    ttl?: number,
    retainUntil?: number,
  ): Promise<boolean> {
    const { key, raw, deadline, redisDeadline } = snapshot;
    const args = [String(Math.min(redisDeadline, until)), raw, value ? JSON.stringify(value) : '', String(ttl ?? '')];
    if (retainUntil !== undefined) args.push(String(retainUntil));
    const result = await bounded(this.client.eval(compareAndSet, { keys: [key], arguments: args }), deadline);
    if (result === -1) throw new Error('Session update expired');
    return result === 1;
  }

  async read(key: string, deadline = storeDeadline()): Promise<Snapshot> {
    deadline = Math.min(deadline, storeDeadline());
    const [raw, now] = (await bounded(this.client.eval(readSession, { keys: [key] }), deadline)) as [string, number];
    // Subtract the entire read round trip, even when the reply was delayed.
    const redisDeadline = now + Math.floor(deadline - performance.now());
    const session = raw && raw !== retiredJson ? JSON.parse(raw) : null;
    return { key, raw, now, deadline, redisDeadline, session };
  }

  // Express issues a fresh ID for both missing and unusable sessions. Only the
  // exact invalid record for this origin can be replaced or deleted.
  async retireUnloadedSession(key: string, origin: string, action: 'login' | 'logout'): Promise<boolean> {
    const snapshot = await this.read(key);
    if (snapshot.raw) {
      const { renewal, loginAttempt } = snapshot.session ?? {};
      if (!renewal || renewal.origin !== origin || validLogin(renewal)) return false;
      if (loginAttempt && loginAttempt.origin !== origin) return false;
    }
    if (action === 'logout') return !snapshot.raw || this.write(snapshot, null);
    return this.write(snapshot, retired, undefined, retirementSeconds);
  }

  async insert(
    key: string,
    value: SessionData | ((now: number) => SessionData),
    ttl: number,
    deadline = storeDeadline(),
    onUnconfirmedWrite?: () => void,
  ): Promise<void> {
    const snapshot = await this.read(key, deadline);
    if (snapshot.raw || ttl <= 0) throw new Error('Login not created');
    const session = typeof value === 'function' ? value(snapshot.now) : value;
    const inserted = await this.write(snapshot, session, undefined, ttl).catch((error: unknown) => {
      onUnconfirmedWrite?.();
      throw error;
    });
    if (!inserted) throw new Error('Login not created');
  }

  async claim(binding: Binding, snapshot: Snapshot, owner: string): Promise<boolean> {
    const login = snapshot.session?.renewal;
    if (
      snapshot.key !== binding.key ||
      !matches(login, binding) ||
      (login.renewalLock?.expiresAt ?? 0) > snapshot.now ||
      (login.retryAtMs ?? 0) > snapshot.now
    )
      return false;
    login.renewalLock = { owner, expiresAt: snapshot.now + 15_000 };
    delete login.retryAtMs;
    return this.write(snapshot, snapshot.session);
  }

  // A concurrent, unrelated session change can require a new JSON comparison.
  // The provider call stays outside this loop.
  async update(
    key: string,
    change: (session: SessionData, now: number) => Update | undefined,
    deadline = storeDeadline(),
    until = Infinity,
  ): Promise<boolean> {
    deadline = Math.min(deadline, storeDeadline());
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this.read(key, deadline);
      if (!snapshot.session) return false;
      const action = change(snapshot.session, snapshot.now);
      if (!action) return false;
      // Five seconds covers the two-second write budget even if this pod drops the reply.
      if (action === 'retire') {
        if (await this.write(snapshot, retired, until, retirementSeconds)) return true;
        continue;
      }
      // Discard the old login without extending either the session or the pending attempt.
      if (typeof action === 'object' && 'loginAttempt' in action) {
        if (await this.write(snapshot, action, until, undefined, action.loginAttempt.expiresAt)) return true;
        continue;
      }
      // A TTL-only touch compares the live session without rewriting the MSAL cache.
      const expiry = typeof action === 'object' ? action : undefined;
      const value = action === 'delete' || expiry?.ttlOnly ? null : snapshot.session;
      if (await this.write(snapshot, value, until, expiry?.ttl)) return true;
    }
    throw new Error('Session update conflict');
  }

  complete(binding: Binding, claimed: RenewableLogin, outcome: Completion, deadline: number): Promise<boolean> {
    const lock = claimed.renewalLock;
    if (!lock) throw new Error('Missing renewal lease');
    return this.update(
      binding.key,
      (session, now) => {
        const live = session.renewal;
        if (
          !matches(live, binding) ||
          live.version !== claimed.version ||
          live.renewalLock?.owner !== lock.owner ||
          live.renewalLock.expiresAt !== lock.expiresAt
        )
          throw new Error('Lost renewal lease');
        if (outcome.kind === 'renewed') {
          live.credentials = outcome.credentials;
          live.version++;
          delete live.retryAtMs;
        } else if (outcome.kind === 'unavailable') {
          live.retryAtMs = now + outcome.retryMs;
        } else {
          // A concurrent interactive sign-in may already be validating its code. Keep only that attempt.
          const { cookie, loginAttempt } = session;
          if (
            !loginAttempt ||
            loginAttempt.origin !== binding.origin ||
            typeof loginAttempt.state !== 'string' ||
            !loginAttempt.state ||
            !Number.isSafeInteger(loginAttempt.expiresAt) ||
            loginAttempt.expiresAt <= now
          )
            return 'delete';
          return { cookie, loginAttempt };
        }
        delete live.renewalLock;
        return 'save';
      },
      deadline,
      lock.expiresAt,
    );
  }
}
