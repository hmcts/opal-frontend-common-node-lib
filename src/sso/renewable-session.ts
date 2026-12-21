import type { Application } from 'express';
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
