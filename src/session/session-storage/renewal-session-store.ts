import { RedisStore } from 'connect-redis';
import type { SessionData } from 'express-session';
import type { RedisClientType } from 'redis';
import {
  bounded,
  loadedSessionKey,
  matches,
  RedisCredentialStore,
  storeDeadline,
  validLogin,
} from '../../sso/cache/redis-credential-store.js';

type Callback = (error?: unknown, session?: SessionData | null) => void;

// Adapt both the Express callback API and connect-redis's promise API without exposing Redis arguments on error.
async function deliver<T extends SessionData | null | void>(
  operation: Promise<T>,
  callback?: Callback,
): Promise<T | void> {
  let result: T;
  try {
    result = await operation;
  } catch {
    const error = new Error('Session store unavailable');
    if (callback) return callback(error);
    throw error;
  }
  if (callback) return callback(null, result ?? null);
  return result;
}

export class RenewalSessionStore extends RedisStore {
  readonly credentials: RedisCredentialStore;
  // Set from the configured frontend origin during SSO route setup. Stub mode leaves this unset.
  origin?: string;

  constructor(
    client: RedisClientType,
    readonly cookieName: string,
  ) {
    super({ client });
    this.credentials = new RedisCredentialStore(client);
  }

  private sessionTtl(session: Pick<SessionData, 'cookie' | 'renewal'>): number {
    return typeof this.ttl === 'function' ? this.ttl(session as SessionData) : this.ttl;
  }

  private async loadSession(id: string): Promise<SessionData | null> {
    const session: SessionData | null = await (this.origin ? bounded(super.get(id), storeDeadline()) : super.get(id));
    if (!session) return null;
    // Only stub sessions use securityToken. Express can still start sign-in with the existing cookie.
    if (this.origin) delete session.securityToken;
    if (session.renewal) {
      if (!this.origin || session.renewal.origin !== this.origin || !validLogin(session.renewal)) return null;
      Object.defineProperty(session.renewal, loadedSessionKey, { value: this.prefix + id });
    }
    return session;
  }

  private async extendActivity(id: string, session: SessionData): Promise<void> {
    const { origin } = this;
    const login = session.renewal;
    if (!origin || login?.origin !== origin) return;

    const key = this.prefix + id;
    await this.credentials.update(key, (live) => {
      if (!matches(live.renewal, { key, origin, loginContext: login.loginContext })) return;
      return { ttl: this.sessionTtl(live) };
    });
  }

  override get(id: string, callback?: Callback) {
    return deliver(this.loadSession(id), callback);
  }

  async createLogin(
    id: string,
    session: Pick<SessionData, 'cookie' | 'renewal'>,
    previousContext?: string,
  ): Promise<void> {
    const login = session.renewal;
    if (
      !id ||
      !this.origin ||
      login?.origin !== this.origin ||
      !validLogin(login) ||
      login.version !== 1 ||
      login.renewalLock ||
      login.retryAtMs !== undefined
    ) {
      throw new Error('Invalid login');
    }
    await deliver(
      this.credentials.saveLogin(
        this.prefix + id,
        { cookie: session.cookie, renewal: login },
        this.sessionTtl(session),
        previousContext,
      ),
    );
  }

  override set(id: string, session: SessionData, callback?: Callback) {
    if (!this.origin && !session.renewal) return super.set(id, session, callback);
    // Only login and renewal write SSO data. Express may still try to save an older request snapshot.
    return this.touch(id, session, callback);
  }

  override touch(id: string, session: SessionData, callback?: Callback) {
    if (!this.origin && !session.renewal) return super.touch(id, session, callback);
    if (this.disableTouch || this.disableTTL) return deliver(Promise.resolve(), callback);
    // A final touch follows dispatch. A failure must not turn a successful Save into a retry.
    return deliver(
      this.extendActivity(id, session).catch(() => undefined),
      callback,
    );
  }

  async revoke(id: string, loginContext?: string): Promise<void> {
    const origin = this.origin;
    if (!origin) throw new Error('Missing SSO origin');
    await this.credentials.update(this.prefix + id, ({ renewal, securityToken }) => {
      // Older pods can still authenticate an access-only session until logout removes it from Redis.
      if (!renewal && loginContext === undefined && securityToken?.access_token) return 'delete';
      if (renewal?.origin !== origin) return;
      // Express discards unreadable logins. Never delete a repaired or replacement login in their place.
      if (loginContext === undefined) return validLogin(renewal) ? undefined : 'delete';
      return renewal.loginContext === loginContext ? 'delete' : undefined;
    });
  }
}
