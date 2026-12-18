import { createHash } from 'node:crypto';
import type { SessionData } from 'express-session';
import type { Application, Request, RequestHandler, Response } from 'express';
import type RoutesConfiguration from '../interfaces/routes-config.js';
import { RenewalSessionStore } from '../session/session-storage/renewal-session-store.js';
import type { SsoConfig } from './sso-configuration.js';

interface SessionSettings {
  origin: string;
  loginCallback: string;
  store: RenewalSessionStore;
  config: SsoConfig;
}

// Proxies are mounted before Routes.enableFor. Bind once per application and look up at request time.
const settings = new WeakMap<Application, SessionSettings>();

export function sessionSettings(app: Application): SessionSettings | undefined {
  return settings.get(app);
}

const sessionLoads = new WeakMap<Request, { started: number; reparse?: RequestHandler; publishSid?: boolean }>();

export function recordSessionLoad(req: Request, parse: RequestHandler): void {
  sessionLoads.set(req, { started: performance.now(), reparse: req.cookies ? parse : undefined });
}

export function sessionLoad(req: Request) {
  return sessionLoads.get(req);
}

// An earlier host parser can use a different key. Reparse sign-in and logout cookies
// with the session key, including Express's secret for res.cookie().
export const parseSsoCookies: RequestHandler = (req, res, next) => {
  const parse = sessionLoad(req)?.reparse;
  if (!parse) return next();
  Reflect.deleteProperty(req, 'cookies');
  parse(req, res, next);
};

export const csrfRecovery = new WeakMap<Application, (req: Request, res: Response) => (() => void) | undefined>();

// Scope cookies across pods without exposing the session ID or login nonce in their names.
export function scopedCookieName(name: string, value: string): string {
  return name + '-' + createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

export function csrfOptions(req: Request) {
  const expires = req.session.cookie.expires;
  return { overwrite: true, cookieOptions: expires ? { expires } : {} };
}

export function loginCookieName(name: string, state: string): string {
  return scopedCookieName('opal-login-' + name, state);
}

export type LoginAttempt = NonNullable<SessionData['loginAttempt']>;

export function currentAttempt(live: SessionData | null, now: number, attempt: LoginAttempt): LoginAttempt | undefined {
  if (!live?.loginAttempt) return;
  const current = live.loginAttempt;
  if (
    current.state !== attempt.state ||
    current.origin !== attempt.origin ||
    current.expiresAt !== attempt.expiresAt ||
    current.expiresAt <= now ||
    (live.renewal && live.renewal.origin !== attempt.origin)
  )
    return;
  return current;
}

// A redirect must never trigger a second Express save, or roll a stale SID on a failed callback.
// For a committed login let Express sign the cookie in its header hook, then skip the res.end save.
export function loginRedirect(res: Response, location: string, publish = false, status = 302): void {
  res.status(status).set('Cache-Control', 'no-store').location(location);
  if (publish) {
    const load = sessionLoad(res.req);
    if (load) load.publishSid = true;
    res.writeHead(status);
  }
  Reflect.deleteProperty(res.req, 'session');
  res.end();
}

function sessionPolicy(req: Request) {
  const policy = req.session.cookie.sameSite;
  // false omits SameSite. Browsers can then apply Lax to a cross-site form POST.
  if (typeof policy === 'string') return policy.toLowerCase();
  return policy === true ? 'strict' : 'lax';
}

export function needsLoginCookie(req: Request): boolean {
  const policy = sessionPolicy(req);
  return req.secure && (policy === 'strict' || policy === 'lax');
}

// An external link omits Strict cookies. A redirect keeps that cross-site context.
// A fresh navigation to the same public path lets the browser present its real SID.
export function resumeStrictEntry(req: Request, res: Response, store: RenewalSessionStore): boolean {
  if (sessionPolicy(req) !== 'strict' || store.hasLoadedSession(req.session)) return false;
  const site = req.get('Sec-Fetch-Site');
  if (site ? site !== 'cross-site' : !req.secure || Object.hasOwn(req.query, 'continue')) return false;
  // An earlier middleware may have saved an anonymous SID. Do not overwrite the omitted Strict cookie.
  Reflect.deleteProperty(req, 'session');
  res
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(
      '<!doctype html><html lang="en"><head><title>Continue</title>' +
        '<meta http-equiv="refresh" content="0;url=?continue"></head>' +
        '<body><a href="?continue">Continue</a></body></html>',
    );
  return true;
}

export function configureRenewal(app: Application, routes: RoutesConfiguration, loginCallback: string): void {
  const store: unknown = app.locals['renewalSessionStore'];
  if (!(store instanceof RenewalSessionStore)) throw new Error('SSO requires Redis session storage');
  const { frontendHostname, clientId, clientSecret, tenantId, microsoftUrl } = routes;
  const url =
    /^https?:\/\/[^/\\\s]/i.test(frontendHostname) && URL.canParse(frontendHostname)
      ? new URL(frontendHostname)
      : undefined;
  // URL parsing normalizes input, but login appends the callback to the original string.
  if (
    !url ||
    frontendHostname !== frontendHostname.trim() ||
    /\p{Cc}/u.test(frontendHostname) ||
    url.username ||
    url.password ||
    /[?#]/.test(frontendHostname)
  ) {
    throw new Error('Invalid frontendHostname for SSO');
  }
  store.origin = url.origin;
  settings.set(app, {
    origin: url.origin,
    loginCallback,
    store,
    config: { clientId, clientSecret, tenantId, microsoftUrl, now: () => Date.now() },
  });
}
