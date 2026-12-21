import type { Request, Response } from 'express';
import { Logger } from '@hmcts/nodejs-logging';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import RedisService from '../services/redis-service.js';
import { bounded, storeDeadline } from './cache/redis-credential-store.js';
import { sessionFailure } from './protected-request.js';
import { sessionSettings } from './renewable-session.js';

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
  const store = sessionSettings(req.app)?.store;
  if (!store) return sessionFailure(req, res, 'unavailable');
  const login = req.session.renewal;
  // Express generates a new ID if it cannot load the MSAL cache. Only trust the original signed cookie.
  const id: unknown = login ? req.sessionID : req.signedCookies?.[store.cookieName];
  if (typeof id === 'string' && id) {
    try {
      await store.revoke(id, login?.loginContext);
    } catch {
      return sessionFailure(req, res, 'unavailable');
    }
  }
  if (login) await clearPermissions(req, login.credentials.accessToken, userState);
  const url = new URL(microsoftUrlWithTenantId + '/oauth2/v2.0/logout');
  url.searchParams.set('post_logout_redirect_uri', ssoLogoutCallback);
  res.redirect(url.href);
}
