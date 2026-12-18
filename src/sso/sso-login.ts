import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ConfidentialClientApplication } from '@azure/msal-node';
import type { SessionData } from 'express-session';
import type RoutesConfiguration from '../interfaces/routes-config.js';
import { retirementSeconds } from './cache/redis-credential-store.js';
import { sessionFailure } from './protected-request.js';
import {
  currentAttempt,
  loginCookieName,
  loginRedirect,
  needsLoginCookie,
  resumeStrictEntry,
  sessionLoads,
  sessionSettings,
} from './renewable-session.js';

export default async function ssoLoginHandler(
  req: Request,
  res: Response,
  client: ConfidentialClientApplication,
  routes: RoutesConfiguration,
): Promise<void> {
  const { frontendHostname, internalServerErrorPath } = routes;
  const settings = sessionSettings(req.app);
  res.set('Cache-Control', 'no-store');
  try {
    if (!settings) throw new Error('SSO unavailable');
    const { store, loginCallback } = settings;
    if (resumeStrictEntry(req, res, store)) return;
    const rejectReplacement = () => {
      Reflect.deleteProperty(req, 'session');
      return sessionFailure(req, res, 'unavailable');
    };
    let publishBy = Infinity;
    const previous: unknown = req.signedCookies[store.cookieName];
    if (typeof previous === 'string' && previous !== req.sessionID && !store.hasLoadedSession(req.session)) {
      // Reserve the old SID before waiting on the provider so another late start cannot win.
      const load = sessionLoads.get(req);
      if (!load) return rejectReplacement();
      publishBy = load.started + retirementSeconds * 1000;
      if (
        performance.now() >= publishBy ||
        !(await store.credentials.retireUnloadedSession(store.prefix + previous, settings.origin, 'login'))
      )
        return rejectReplacement();
    }
    const state = randomUUID();
    const redirectUri = frontendHostname + loginCallback;
    const url = await client.getAuthCodeUrl({ scopes: ['user.read'], redirectUri, responseMode: 'form_post', state });
    if (performance.now() >= publishBy) return rejectReplacement();
    const fresh = await store.beginLogin(req.sessionID, req.session as SessionData, state);
    const pointer = needsLoginCookie(req);
    if (pointer) {
      // The acknowledgement can arrive after logout. Check again before publishing the pointer.
      const { session, now } = await store.credentials.read(store.prefix + req.sessionID);
      const attempt = req.session.loginAttempt;
      if (!attempt || !currentAttempt(session, now, attempt)) throw new Error('Superseded login');
    }
    // The provider or session write can outlast the old SID's marker.
    if (performance.now() >= publishBy) return rejectReplacement();
    if (pointer) {
      res.cookie(loginCookieName(store.cookieName, state), 'login.' + req.sessionID + '.' + state, {
        signed: true,
        secure: true,
        httpOnly: true,
        sameSite: 'none',
        path: new URL(redirectUri).pathname,
        maxAge: 600_000,
      });
    }
    loginRedirect(res, url, fresh);
  } catch {
    loginRedirect(res, frontendHostname + internalServerErrorPath, false, 303);
  }
}
