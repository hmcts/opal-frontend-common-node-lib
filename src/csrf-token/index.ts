import { doubleCsrf } from 'csrf-csrf';
import type { Application, Request } from 'express';
import { sessionSettings } from '../sso/renewable-session.js';
import { isWrite, sessionFailure } from '../sso/protected-request.js';

export class CSRFToken {
  public enableFor(app: Application, secret: string, cookieName: string, sameSite: boolean, secure: boolean): void {
    const isCallback = (req: Request) =>
      req.method === 'POST' && req.path === (sessionSettings(req.app)?.loginCallback ?? '/sso/login-callback');
    const { doubleCsrfProtection } = doubleCsrf({
      getSecret: () => secret,
      skipCsrfProtection: isCallback,
      cookieName,
      cookieOptions: { sameSite, secure, path: '/' },
      getSessionIdentifier: (req) => req.session.id,
      getCsrfTokenFromRequest: (req) => {
        const value: unknown = req.cookies[cookieName];
        return typeof value === 'string' ? value.split('|')[0] : null;
      },
    });

    app.use((req, res, next) => {
      const settings = sessionSettings(req.app);
      if (settings && isWrite(req) && !isCallback(req) && !req.session.renewal) {
        return sessionFailure(req, res, 'sign-in');
      }
      doubleCsrfProtection(req, res, (error) => {
        if (settings && error) {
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
