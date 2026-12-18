import { doubleCsrf } from 'csrf-csrf';
import type { Application, Request } from 'express';
import { csrfOptions, csrfRecovery, scopedCookieName, sessionSettings } from '../sso/renewable-session.js';
import { isWrite, sessionFailure } from '../sso/protected-request.js';
import { Jwt } from '../utils/jwt.js';

export class CSRFToken {
  public enableFor(app: Application, secret: string, cookieName: string, sameSite: boolean, secure: boolean): void {
    const isCallback = (req: Request) =>
      req.method === 'POST' && req.path === (sessionSettings(req.app)?.loginCallback ?? '/sso/login-callback');
    const forCookie = (name: string) =>
      doubleCsrf({
        getSecret: () => secret,
        skipCsrfProtection: isCallback,
        cookieName: name,
        cookieOptions: { sameSite, secure, path: '/' },
        getSessionIdentifier: (req) => req.session.id,
        getCsrfTokenFromRequest: (req) => {
          const value: unknown = req.cookies[name];
          return typeof value === 'string' ? value.split('|')[0] : null;
        },
      });
    const primary = forCookie(cookieName);
    const recovered = (req: Request) => forCookie(scopedCookieName(cookieName, req.sessionID));

    // A recovery response can arrive after a new login. Keep it separate from the callback cookie.
    csrfRecovery.set(app, (req, res) => {
      if (req.method !== 'GET' || req.get('sec-fetch-site') !== 'same-origin' || primary.validateRequest(req)) return;
      const fallback = recovered(req);
      if (fallback.validateRequest(req)) return;
      return () => fallback.generateCsrfToken(req, res, csrfOptions(req));
    });

    app.use((req, res, next) => {
      const settings = sessionSettings(req.app);
      // Express supplies a new, blank session when a signed ID is no longer live.
      if (
        settings &&
        isWrite(req) &&
        !isCallback(req) &&
        !req.session.renewal &&
        Jwt.isJwtExpired(req.session.securityToken?.access_token)
      ) {
        return sessionFailure(req, res, 'sign-in');
      }
      primary.doubleCsrfProtection(req, res, (error) => {
        if (settings && error) {
          if (error === primary.invalidCsrfTokenError && recovered(req).validateRequest(req)) return next();
          res.sendStatus(403);
          return;
        }
        next(error);
      });
    });

    app.use((req, res, next) => {
      if (!sessionSettings(req.app) && !isCallback(req) && req.csrfToken) {
        req.csrfToken({ overwrite: true, validateOnReuse: true });
      }
      next();
    });
  }
}
