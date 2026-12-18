import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { SessionData } from 'express-session';
import type { LoginAttempt } from './renewable-session.js';
import { getActiveOperationId } from '../app-insights/operation-id.js';
import type OpalUserServiceConfiguration from '../interfaces/opal-user-service-config.js';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import { handleCheckUser } from '../services/opal-user-service.js';
import { bounded, storeDeadline } from './cache/redis-credential-store.js';
import {
  csrfOptions,
  currentAttempt,
  loginCookieName,
  loginRedirect,
  needsLoginCookie,
  sessionSettings,
} from './renewable-session.js';
import { acquireLoginCredentials } from './resolve-credential.js';
import type { RenewalSessionStore } from '../session/session-storage/renewal-session-store.js';

interface SsoLoginCallbackHandlerOptions {
  req: Request;
  res: Response;
  frontendHostname: string;
  internalServerErrorPath: string;
  opalUserServiceConfig: OpalUserServiceConfiguration;
  opalUserServiceUrl: string;
  userStateConfiguration: UserStateConfiguration;
}

async function loginSource(req: Request, store: RenewalSessionStore, state: string) {
  const name = store.cookieName;
  // A presented session always wins, including an invalid, expired or different SID.
  if (Object.hasOwn(req.signedCookies, name) || Object.hasOwn(req.cookies, name)) {
    return { id: req.sessionID, attempt: req.session.loginAttempt };
  }
  if (!needsLoginCookie(req)) return;
  const key = loginCookieName(name, state);
  const pointer: unknown = req.signedCookies[key];
  if (typeof pointer !== 'string') return;
  const [purpose, id, nonce, ...extra] = pointer.split('.');
  if (purpose !== 'login' || !id || nonce !== state || extra.length) return;
  const source = await store.get(id);
  return { id, attempt: source?.loginAttempt };
}

function disconnected(res: Response): boolean {
  return res.destroyed || res.writableEnded || res.req.aborted || res.req.socket.destroyed;
}

// Reserve before spending the code. Check the very same live attempt again at publication.
async function changeAttempt(
  store: RenewalSessionStore,
  id: string,
  attempt: LoginAttempt,
  action: 'claim' | 'consume',
  res: Response,
): Promise<void> {
  if (disconnected(res)) throw new Error('Login disconnected');
  const changed = await store.credentials.update(
    store.prefix + id,
    (live, now) => {
      const current = currentAttempt(live, now, attempt);
      if (!current || disconnected(res)) return;
      if (action === 'consume') return current.claimed === true ? 'retire' : undefined;
      if (current.claimed !== undefined) return;
      current.claimed = true;
      return 'save';
    },
    storeDeadline(),
    attempt.expiresAt,
  );
  if (!changed || disconnected(res)) throw new Error('Login no longer current');
}

export default async function ssoLoginCallbackHandler({
  req,
  res,
  frontendHostname,
  internalServerErrorPath,
  opalUserServiceConfig,
  opalUserServiceUrl,
  userStateConfiguration,
}: SsoLoginCallbackHandlerOptions): Promise<void> {
  try {
    const settings = sessionSettings(req.app);
    const { code, state, error } = req.body ?? {};
    if (!settings || !req.csrfToken || typeof state !== 'string' || !state) throw new Error('Missing login response');
    const { store, origin, loginCallback, config } = settings;
    const source = await loginSource(req, store, state);
    const attempt = source?.attempt;
    if (
      !source ||
      !attempt ||
      attempt.state !== state ||
      attempt.origin !== origin ||
      !Number.isSafeInteger(attempt.expiresAt)
    )
      throw new Error('Invalid login attempt');
    await changeAttempt(store, source.id, attempt, 'claim', res);
    if (error !== undefined || typeof code !== 'string' || !code.trim()) throw new Error('Unsuccessful sign-in');
    const credentials = await acquireLoginCredentials(code, frontendHostname + loginCallback, config);

    if (disconnected(res)) return;
    const allowed = await handleCheckUser(opalUserServiceUrl, credentials.accessToken, opalUserServiceConfig, {
      app: req.app,
      userStateConfiguration,
      // Check after the permission lookup and again before each retry or follow-up write.
      isLoginCurrent: async () => {
        if (disconnected(res)) return false;
        const started = performance.now();
        const live = await store.credentials.read(store.prefix + source.id).catch(() => undefined);
        if (!live || disconnected(res)) return false;
        // Redis sampled its clock before the reply arrived. Allow for the full round trip.
        const elapsed = Math.ceil(performance.now() - started);
        return currentAttempt(live.session, live.now + elapsed, attempt)?.claimed === true;
      },
    });
    if (!allowed || disconnected(res)) throw new Error('User check failed');

    // Keep the original SID live while the replacement is being saved. A later start or logout
    // can still win. Express regenerate() would unconditionally destroy the original a second time.
    req.sessionStore.generate(req);
    const loginContext = randomUUID();
    req.session.renewal = { origin, loginContext, version: 1, credentials };
    try {
      await bounded(store.createLogin(req.sessionID, req.session as SessionData), storeDeadline());
      await changeAttempt(store, source.id, attempt, 'consume', res);
    } catch (error) {
      // A lost acknowledgement can leave an unpublished session. Delete only our own candidate.
      await store.credentials
        .update(store.prefix + req.sessionID, (live) =>
          live.renewal?.loginContext === loginContext ? 'delete' : undefined,
        )
        .catch(() => undefined);
      throw error;
    }
    req.session.touch();
    req.csrfToken(csrfOptions(req));
    if (needsLoginCookie(req)) {
      res.clearCookie(loginCookieName(store.cookieName, state), {
        path: new URL(frontendHostname + loginCallback).pathname,
        secure: true,
        httpOnly: true,
        sameSite: 'none',
      });
    }
    loginRedirect(res, frontendHostname, true);
  } catch {
    if (disconnected(res)) return;
    const operationId = getActiveOperationId();
    const query = operationId ? '?operationId=' + encodeURIComponent(operationId) : '';
    loginRedirect(res, frontendHostname + internalServerErrorPath + query, false, 303);
  }
}
