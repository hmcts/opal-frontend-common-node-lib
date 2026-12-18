import type { Request, Response } from 'express';
import { Logger } from '@hmcts/nodejs-logging';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import RedisService from '../services/redis-service.js';
import { bounded, storeDeadline } from './cache/redis-credential-store.js';
import { sessionFailure } from './protected-request.js';
import { loginRedirect, resumeStrictEntry, sessionSettings } from './renewable-session.js';

// Permission cache cleanup is best effort. It cannot keep the locally revoked login alive.
async function clearPermissions(req: Request, token: string, userState: UserStateConfiguration): Promise<void> {
  try {
    const redis = new RedisService();
    const key = redis.getCacheKey(token, userState.tokenClaim, userState.cacheKeyPrefix);
    if (key) await bounded(redis.deleteCachedJsonObject(req.app, key), storeDeadline());
  } catch {
    Logger.getLogger('sso-logout').warn('Unable to clear user state cache during logout');
  }
}

export default async function ssoLogout(
  req: Request,
  res: Response,
  microsoftUrlWithTenantId: string,
  ssoLogoutCallback: string,
  userState: UserStateConfiguration,
): Promise<void> {
  const token = req.session.renewal?.credentials.accessToken ?? req.session.securityToken?.access_token;
  const settings = sessionSettings(req.app);
  try {
    if (!settings) throw new Error('SSO unavailable');
    const { store, origin } = settings;
    if (resumeStrictEntry(req, res, store)) return;
    if (store.hasLoadedSession(req.session)) {
      await bounded(store.revoke(req.sessionID), storeDeadline());
    } else {
      // Express discarded the original SID. Never revoke a repaired login or the new anonymous session.
      const previous: unknown = req.signedCookies[store.cookieName];
      if (typeof previous === 'string' && previous !== req.sessionID) {
        const revoked = await store.credentials.retireUnloadedSession(store.prefix + previous, origin, 'logout');
        if (!revoked) return sessionFailure(req, res, 'unavailable');
      }
    }
  } catch {
    return sessionFailure(req, res, 'unavailable');
  }

  if (token) await clearPermissions(req, token, userState);
  const url = new URL(microsoftUrlWithTenantId + '/oauth2/v2.0/logout');
  url.searchParams.set('post_logout_redirect_uri', ssoLogoutCallback);
  loginRedirect(res, url.href);
}
