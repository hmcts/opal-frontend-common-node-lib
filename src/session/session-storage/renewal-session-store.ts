import { RedisStore } from 'connect-redis';
import type { Request } from 'express';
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
  // Express hydrates a stored SID via createSession and generates an empty session for a missing SID.
  private readonly loadedSessions = new WeakSet<Partial<SessionData>>();
  readonly credentials: RedisCredentialStore;
  // Set from the configured frontend origin during SSO route setup. Stub mode leaves this unset.
  origin?: string;

  constructor(
    client: RedisClientType,
    readonly cookieName = 'connect.sid',
  ) {
    super({ client });
    this.credentials = new RedisCredentialStore(client);
  }

  private sessionTtl(session: SessionData): number {
    return typeof this.ttl === 'function' ? this.ttl(session) : this.ttl;
  }

  private async loadSession(id: string): Promise<SessionData | null> {
    const session: SessionData | null = await (this.origin ? bounded(super.get(id), storeDeadline()) : super.get(id));
    if (!session) return null;
    if ('loginRetired' in session && session.loginRetired === true) throw new Error('Login in progress');
    if (session.loginAttempt && (!this.origin || session.loginAttempt.origin !== this.origin)) return null;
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
      if (live.loginAttempt && live.loginAttempt.origin !== origin) return;
      if (!matches(live.renewal, { key, origin, loginContext: login.loginContext })) return;
      return { ttl: this.sessionTtl(live), ttlOnly: true };
    });
  }

  private async remove(id: string, requireLive: boolean): Promise<void> {
    const deleted = await this.credentials.update(this.prefix + id, (live) => {
      if (
        (live.renewal && live.renewal.origin !== this.origin) ||
        (live.loginAttempt && live.loginAttempt.origin !== this.origin)
      )
        return;
      return 'delete';
    });
    if (requireLive && !deleted) throw new Error('Session already replaced');
  }

  override createSession(req: Request, data: SessionData) {
    const session = super.createSession(req, data);
    this.loadedSessions.add(session);
    return session;
  }

  hasLoadedSession(session: Partial<SessionData>): boolean {
    return this.loadedSessions.has(session);
  }

  async beginLogin(id: string, session: SessionData, state: string): Promise<boolean> {
    const { origin } = this;
    if (!origin) throw new Error('Missing SSO origin');
    const key = this.prefix + id;
    const attempt = (now: number) => ({ origin, state, expiresAt: now + 600_000 });
    if (!this.hasLoadedSession(session)) {
      // Anonymous starts need a durable SID before the redirect. Unfinished visits expire with the attempt.
      await this.credentials.insert(
        key,
        (now) => {
          session.loginAttempt = attempt(now);
          return { cookie: session.cookie, loginAttempt: session.loginAttempt };
        },
        Math.min(this.sessionTtl(session), 600),
      );
      return true;
    }
    const previousState = session.loginAttempt?.state;
    const saved = await this.credentials.update(key, (live, now) => {
      if (
        live.renewal?.loginContext !== session.renewal?.loginContext ||
        (live.renewal && live.renewal.origin !== origin) ||
        (live.loginAttempt && live.loginAttempt.origin !== origin) ||
        live.loginAttempt?.state !== previousState
      )
        return;
      live.loginAttempt = attempt(now);
      session.loginAttempt = live.loginAttempt;
      if (live.renewal) return 'save';
      delete live.securityToken;
      return { ttl: Math.min(this.sessionTtl(session), 600) };
    });
    if (!saved) throw new Error('Superseded login');
    return false;
  }

  override get(id: string, callback?: Callback) {
    return deliver(this.loadSession(id), callback);
  }

  async createLogin(id: string, session: SessionData): Promise<void> {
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
      this.credentials.insert(this.prefix + id, { cookie: session.cookie, renewal: login }, this.sessionTtl(session)),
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

  revoke(id: string) {
    return deliver(this.remove(id, true));
  }

  override destroy(id: string, callback?: Callback) {
    if (!this.origin) return super.destroy(id, callback);
    return deliver(this.remove(id, false), callback);
  }
}
