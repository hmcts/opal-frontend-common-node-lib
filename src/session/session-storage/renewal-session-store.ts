import { isDeepStrictEqual } from 'node:util';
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
  type RenewableLogin,
  validLogin,
} from '../../sso/cache/redis-credential-store.js';

type Callback = (error?: unknown, session?: SessionData | null) => void;
type Fields = Record<string, unknown>;

interface SaveState {
  fields: Fields;
  cookieDeadline: number;
  fromBrowser?: boolean;
  needsInsert?: boolean;
  unconfirmed?: SessionData;
  pending?: Promise<void>;
  attempted?: Fields;
  attemptedCookieDeadline?: number;
}

function cookieDeadline(expires: SessionData['cookie']['expires']): number {
  return expires ? new Date(expires).getTime() : 0;
}

// Lost-reply reconciliation compares Redis JSON. Dates become strings, undefined
// fields disappear and Express cookies supply their persisted attributes via toJSON.
function redisSnapshot(value: object): object {
  const json = JSON.stringify(value);
  return JSON.parse(json);
}

function copyFields(session: SessionData): Fields {
  const entries = Object.entries(session).filter(
    ([name]) => name !== 'renewal' && name !== 'cookie' && name !== 'loginAttempt',
  );
  return redisSnapshot(Object.fromEntries(entries)) as Fields;
}

function copyField(target: object, source: Fields, name: string): void {
  if (Object.hasOwn(source, name))
    Object.defineProperty(target, name, { value: source[name], enumerable: true, configurable: true });
  else Reflect.deleteProperty(target, name);
}

function canUpdateSession(
  live: SessionData,
  key: string,
  origin: string | undefined,
  login: RenewableLogin | undefined,
): boolean {
  if (!origin || (live.loginAttempt && live.loginAttempt.origin !== origin)) return false;
  if (!login) return !live.renewal;
  return login.origin === origin && matches(live.renewal, { key, origin, loginContext: login.loginContext });
}

function mergeChanges(live: SessionData, before: Fields, after: Fields, attempted?: Fields): void {
  const names = new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(attempted ?? {})]);
  for (const name of names) {
    // Retain evidence of an earlier commit even if the next write also fails.
    if (attempted && isDeepStrictEqual(Reflect.get(live, name), attempted[name])) copyField(before, attempted, name);
    if (!isDeepStrictEqual(before[name], after[name])) copyField(live, after, name);
  }
}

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
  // Express shares the nested login within one request, even when another request loads the same ID.
  private readonly saves = new WeakMap<object, SaveState>();
  // Express supplies only the SID to destroy(), including during regeneration.
  private readonly inserting = new Map<string, Promise<void>>();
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

  private sessionTtl(session: SessionData, expires = session.cookie.expires): number {
    if (typeof this.ttl === 'function') return this.ttl(session);
    return expires ? Math.ceil((cookieDeadline(expires) - Date.now()) / 1000) : this.ttl;
  }

  private async loadSession(id: string): Promise<SessionData | null> {
    const session: SessionData | null = await (this.origin ? bounded(super.get(id), storeDeadline()) : super.get(id));
    if (!session) return null;
    if ('loginRetired' in session && session.loginRetired === true) throw new Error('Login in progress');
    if (session.loginAttempt && (!this.origin || session.loginAttempt.origin !== this.origin)) return null;
    if (session.renewal) {
      if (!this.origin || session.renewal.origin !== this.origin || !validLogin(session.renewal)) return null;
      Object.defineProperty(session.renewal, loadedSessionKey, { value: this.prefix + id });
    }
    if (!this.origin) return session;
    this.saves.set(session.renewal ?? session, {
      fields: copyFields(session),
      cookieDeadline: cookieDeadline(session.cookie.expires),
    });
    return session;
  }

  private async waitForSave(key: string, state: SaveState, deadline: number): Promise<void> {
    if (state.pending) await bounded(state.pending, deadline);
    const initial = state.unconfirmed;
    if (!initial) return;
    // The insert may have committed. Accept only the exact snapshot we tried to
    // insert. An absent or changed record cannot authorise a fresh insertion.
    const { raw } = await this.credentials.read(key, deadline);
    if (raw !== JSON.stringify(initial)) throw new Error('Initial session changed');
    state.fields = copyFields(initial);
    state.cookieDeadline = cookieDeadline(initial.cookie.expires);
    delete state.needsInsert;
    delete state.unconfirmed;
  }

  private async updateSession(
    id: string,
    session: SessionData,
    login: RenewableLogin | undefined,
    state: SaveState,
    operation: 'save' | 'touch',
  ): Promise<void> {
    const deadline = storeDeadline();
    const key = this.prefix + id;
    const origin = this.origin;
    const after = operation === 'save' ? copyFields(session) : undefined;
    const initialCookie = state.needsInsert && after ? redisSnapshot(session.cookie) : undefined;
    const expires = structuredClone(session.cookie.expires ?? null);
    const requestedDeadline = cookieDeadline(expires);
    const validOnEntry = requestedDeadline > Date.now();

    // Capture the cookie and any edits at invocation. Include queue time in the store deadline.
    if (state.pending) await this.waitForSave(key, state, deadline);
    // An initial read failure is safe to retry. A lost write reply needs reconciliation.
    if (state.needsInsert) {
      if (!after) return;
      const initial = { ...after, cookie: initialCookie } as SessionData;
      await this.credentials.insert(key, initial, this.sessionTtl(initial), deadline, () => {
        state.unconfirmed = initial;
      });
      state.fields = after;
      state.cookieDeadline = requestedDeadline;
      delete state.needsInsert;
      return;
    }
    const { fields, attempted, attemptedCookieDeadline } = state;
    const saveWithoutRoll = after ? 'save' : undefined;
    const saved = await this.credentials.update(
      key,
      (live) => {
        if (!canUpdateSession(live, key, origin, login)) return;
        const attemptOnly = live.loginAttempt && !live.renewal && !live.securityToken;
        if (after) {
          mergeChanges(live, fields, after, attempted);
          state.attempted = after;
        }
        // Ordinary activity cannot restore credentials or roll an unfinished sign-in beyond its deadline.
        if (attemptOnly) {
          delete live.securityToken;
          return saveWithoutRoll;
        }
        // Express can recalculate originalMaxAge during a roll. Compare the actual deadlines instead.
        const liveDeadline = cookieDeadline(live.cookie.expires);
        // A lost reply can leave this request's own roll in Redis. A later roll still wins.
        if (liveDeadline === attemptedCookieDeadline) state.cookieDeadline = liveDeadline;
        delete state.attemptedCookieDeadline;
        if (liveDeadline > requestedDeadline && (operation === 'touch' || liveDeadline > state.cookieDeadline)) {
          return saveWithoutRoll;
        }
        const ttl = this.sessionTtl(session, expires);
        // If the cookie expired in flight, let Redis expire it naturally. A rolled save may already be queued.
        if (ttl <= 0) {
          if (!after) return;
          return validOnEntry ? 'save' : 'delete';
        }
        if (expires) {
          live.cookie.expires = expires;
          state.attemptedCookieDeadline = requestedDeadline;
        }
        return { ttl, ttlOnly: !after && !expires };
      },
      deadline,
    );
    if (!saved) return;
    if (state.attemptedCookieDeadline !== undefined) {
      state.cookieDeadline = state.attemptedCookieDeadline;
      delete state.attemptedCookieDeadline;
    }
    if (after) {
      state.fields = after;
      delete state.attempted;
    }
  }

  private queueUpdate(
    id: string,
    session: SessionData,
    login: RenewableLogin | undefined,
    operation: 'save' | 'touch',
  ) {
    const state: SaveState = this.saves.get(login ?? session) ?? { fields: {}, cookieDeadline: 0, needsInsert: !login };
    const update = this.updateSession(id, session, login, state, operation);
    // Report save errors to their caller while allowing the next operation to proceed.
    const pending = update.catch(() => undefined);
    state.pending = pending;
    if (state.needsInsert) {
      this.inserting.set(id, pending);
      void pending.then(() => {
        if (this.inserting.get(id) === pending) this.inserting.delete(id);
      });
    }
    this.saves.set(login ?? session, state);
    return update;
  }

  private async remove(id: string, requireLive: boolean): Promise<void> {
    const deadline = storeDeadline();
    const pending = this.inserting.get(id);
    if (pending) await bounded(pending, deadline);
    const deleted = await this.credentials.update(
      this.prefix + id,
      (live) => {
        if (
          (live.renewal && live.renewal.origin !== this.origin) ||
          (live.loginAttempt && live.loginAttempt.origin !== this.origin)
        )
          return;
        return 'delete';
      },
      deadline,
    );
    if (requireLive && !deleted) throw new Error('Session already replaced');
  }

  // Express also calls createSession on reload. Saving and reloading a fresh ID
  // during this request does not mean that the browser supplied it.
  override createSession(req: Request, data: SessionData) {
    const previous = req.session;
    const session = super.createSession(req, data);
    const state = this.saves.get(data.renewal ?? data);
    if (state) {
      state.fromBrowser = !previous || this.hasLoadedSession(previous);
      this.saves.set(session, state);
    }
    return session;
  }

  hasLoadedSession(session: Partial<SessionData>): boolean {
    return this.saves.get(session)?.fromBrowser === true;
  }

  async beginLogin(id: string, session: SessionData, state: string): Promise<boolean> {
    const { origin } = this;
    if (!origin) throw new Error('Missing SSO origin');
    const key = this.prefix + id;
    const attempt = (now: number) => ({ origin, state, expiresAt: now + 600_000 });
    const existing = this.saves.get(session.renewal ?? session);
    if (existing?.needsInsert) await this.waitForSave(key, existing, storeDeadline());
    if (!existing || existing.needsInsert) {
      // Anonymous starts need a durable SID before the redirect. Unfinished visits expire with the attempt.
      await this.credentials.insert(
        key,
        (now) => {
          session.loginAttempt = attempt(now);
          return session;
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
      // Express signs a fresh SID only when its session has changed, including after an explicit save.
      session.loginAttempt = live.loginAttempt;
      return live.renewal || live.securityToken ? 'save' : { ttl: Math.min(this.sessionTtl(session), 600) };
    });
    if (!saved) throw new Error('Superseded login');
    return !this.hasLoadedSession(session);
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
    const fields = copyFields(session);
    await deliver(this.credentials.insert(this.prefix + id, session, this.sessionTtl(session)));
    this.saves.set(login, { fields, cookieDeadline: cookieDeadline(session.cookie.expires) });
  }

  override set(id: string, session: SessionData, callback?: Callback) {
    const login = session.renewal;
    if (!login && !this.origin) return super.set(id, session, callback);
    if (!login && session.loginAttempt && !this.saves.has(session)) return deliver(Promise.resolve(), callback);
    return deliver(this.queueUpdate(id, session, login, 'save'), callback);
  }

  override touch(id: string, session: SessionData, callback?: Callback) {
    const login = session.renewal;
    if (!this.origin && !login) return super.touch(id, session, callback);
    if (this.disableTouch || this.disableTTL || (login && login.origin !== this.origin))
      return deliver(Promise.resolve(), callback);
    // A final TTL touch follows dispatch. Reporting a failed write here could cause a duplicate submission.
    const touch = this.queueUpdate(id, session, login, 'touch');
    return deliver(
      touch.catch(() => undefined),
      callback,
    );
  }

  revoke(id: string) {
    return deliver(this.remove(id, true));
  }

  override destroy(id: string, callback?: Callback) {
    if (!this.origin) return super.destroy(id, callback);
    // Express regenerates by destroying even an unsaved ID.
    return deliver(this.remove(id, false), callback);
  }
}
