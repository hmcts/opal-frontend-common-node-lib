import type { SessionData } from 'express-session';
import type { RedisClientType } from 'redis';
import { validStoredCredentials, type Credentials } from '../msal-cache.js';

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

type LoginSession = Pick<SessionData, 'cookie' | 'renewal'>;
type Update = 'save' | 'delete' | { ttl: number };

interface Snapshot {
  key: string;
  raw: string;
  session: SessionData | null;
  now: number;
  deadline: number;
  redisDeadline: number;
}

// Redis holds JSON from other processes. Check the coordination metadata before making a claim.
export function validLogin(login: RenewableLogin): boolean {
  const { credentials, version, renewalLock: lock, retryAtMs } = login;
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  return (
    text(login.loginContext) &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    validStoredCredentials(credentials) &&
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
  return redis.call('SET', KEYS[1], ARGV[3], 'XX', 'KEEPTTL') and 1 or 0
`;

export class RedisCredentialStore {
  constructor(private readonly client: Pick<RedisClientType, 'eval'>) {}

  private async write(
    snapshot: Snapshot,
    value: LoginSession | null,
    until = Infinity,
    ttl?: number,
  ): Promise<boolean> {
    const { key, raw, deadline, redisDeadline } = snapshot;
    const args = [String(Math.min(redisDeadline, until)), raw, value ? JSON.stringify(value) : '', String(ttl ?? '')];
    const result = await bounded(this.client.eval(compareAndSet, { keys: [key], arguments: args }), deadline);
    if (result === -1) throw new Error('Session update expired');
    return result === 1;
  }

  async read(key: string, deadline = storeDeadline()): Promise<Snapshot> {
    deadline = Math.min(deadline, storeDeadline());
    const [raw, now] = (await bounded(this.client.eval(readSession, { keys: [key] }), deadline)) as [string, number];
    // Subtract the entire read round trip, even when the reply was delayed.
    const redisDeadline = now + Math.floor(deadline - performance.now());
    const session = raw ? JSON.parse(raw) : null;
    return { key, raw, now, deadline, redisDeadline, session };
  }

  // Replace credentials only if the login that started this request is still current.
  async saveLogin(key: string, value: LoginSession, ttl: number, previousContext?: string): Promise<void> {
    const snapshot = await this.read(key);
    const live = snapshot.session?.renewal;
    if (live?.loginContext !== previousContext || (live && live.origin !== value.renewal?.origin)) {
      throw new Error('Login changed');
    }
    if (ttl <= 0 || !(await this.write(snapshot, value, undefined, ttl))) throw new Error('Login not saved');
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

  // A sign-in or renewal can change the record between the read and the conditional write.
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
      const ttl = typeof action === 'object' ? action.ttl : undefined;
      if (await this.write(snapshot, action === 'save' ? snapshot.session : null, until, ttl)) return true;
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
          return 'delete';
        }
        delete live.renewalLock;
        return 'save';
      },
      deadline,
      lock.expiresAt,
    );
  }
}
