import type { NextFunction, Request, Response } from 'express';
import { Application } from 'express';
import bodyParser from 'body-parser';
import { ssoLogin, ssoLoginCallback } from '../sso/index.js';
import ssoAuthenticated from '../sso/sso-authenticated.js';
import createMsalInstance from '../sso/sso-configuration.js';
import ssoLogout from '../sso/sso-logout.js';
import { ssoLoginCallbackStub, ssoLoginStub, ssoLogoutCallbackStub } from '../stubs/sso/index.js';
import sessionExpiry from '../session/session-expiry/index.js';
import ExpiryConfiguration from '../interfaces/session-expiry-config.js';
import RoutesConfiguration from '../interfaces/routes-config.js';
import ProxyConfiguration from '../interfaces/proxy-config.js';
import SsoConfiguration from '../interfaces/sso-config.js';
import SessionConfiguration from '../interfaces/session-config.js';
import ssoLogoutCallback from '../sso/sso-logout-callback.js';
import ssoSilentRenew from '../sso/sso-silent-renew.js';
import { restoreSessionTokenCache } from '../sso/session-token-cache.js';
import OpalUserServiceConfig from '../interfaces/opal-user-service-config.js';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import { getUserState } from '../user-state/index.js';

export interface EnableRoutesOptions {
  app: Application;
  ssoEnabled: boolean;
  expiryConfiguration: ExpiryConfiguration;
  routesConfiguration: RoutesConfiguration;
  sessionConfiguration: SessionConfiguration;
  ssoConfiguration: SsoConfiguration;
  opalUserServiceConfig: OpalUserServiceConfig;
  userStateConfiguration: UserStateConfiguration;
  proxyConfiguration: ProxyConfiguration;
}

export class Routes {
  private requireConfiguredUrl(url: string | null | undefined, key: keyof ProxyConfiguration): string {
    if (!url) {
      throw new Error(`Missing ${key} for route setup`);
    }

    return url;
  }

  private setupSSORoutes(
    app: Application,
    ssoConfiguration: SsoConfiguration,
    routesConfiguration: RoutesConfiguration,
    expiryConfiguration: ExpiryConfiguration,
    opalUserServiceConfig: OpalUserServiceConfig,
    userStateConfiguration: UserStateConfiguration,
    opalUserServiceUrl: string,
  ): void {
    if (!routesConfiguration.clientId || !routesConfiguration.clientSecret || !routesConfiguration.tenantId) {
      throw new Error('Missing essential SSO configuration fields: clientId, clientSecret, or tenantId');
    }

    const createMsalInstanceForSession = (session: Request['session']) => {
      const confidentialClient = createMsalInstance(
        routesConfiguration.clientId,
        routesConfiguration.clientSecret,
        routesConfiguration.tenantId,
        routesConfiguration.microsoftUrl,
      );

      restoreSessionTokenCache({ session }, confidentialClient);

      return confidentialClient;
    };

    // LOGIN
    app.get(ssoConfiguration.login, (req: Request, res: Response, next: NextFunction) =>
      ssoLogin(
        res,
        next,
        createMsalInstanceForSession(req.session),
        routesConfiguration.frontendHostname,
        ssoConfiguration.loginCallback,
      ),
    );

    // LOGIN CALLBACK
    app.post(ssoConfiguration.loginCallback, (req: Request, res: Response) =>
      ssoLoginCallback({
        req,
        res,
        msalInstance: createMsalInstanceForSession(req.session),
        ssoLoginCallback: ssoConfiguration.loginCallback,
        frontendHostname: routesConfiguration.frontendHostname,
        internalServerErrorPath: routesConfiguration.internalServerErrorPath,
        clientId: routesConfiguration.clientId,
        maxSessionLifetimeInMilliseconds: expiryConfiguration.maxSessionLifetimeInMilliseconds,
        opalUserServiceConfig,
        opalUserServiceUrl,
        userStateConfiguration,
      }),
    );

    // LOGOUT
    app.get(ssoConfiguration.logout, (req: Request, res: Response) =>
      ssoLogout(
        res,
        `${routesConfiguration.microsoftUrl}${routesConfiguration.tenantId}`,
        `${routesConfiguration.frontendHostname}${ssoConfiguration.logoutCallback}`,
      ),
    );

    // LOGOUT CALLBACK
    app.get(ssoConfiguration.logoutCallback, (req: Request, res: Response, next: NextFunction) =>
      ssoLogoutCallback(req, res, next, routesConfiguration.prefix, { userStateConfiguration }),
    );

    // AUTHENTICATED
    app.get(ssoConfiguration.authenticated, (req: Request, res: Response) =>
      ssoAuthenticated(req, res, expiryConfiguration.maxSessionLifetimeInMilliseconds),
    );

    // MSAL uses the token cache persisted in the user's server-side session for silent renewal.
    app.post('/sso/silent-renew', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const session = req.session;
        // Renewal writes conditionally to the store. Suppress Express auto-save and rolling cookies.
        Reflect.deleteProperty(req, 'session');
        const msalInstance = createMsalInstanceForSession(session);
        await ssoSilentRenew({
          req,
          session,
          res,
          msalInstance,
          clientId: routesConfiguration.clientId,
          testMode: expiryConfiguration.testMode,
          expiryTimeInMilliseconds: expiryConfiguration.expiryTimeInMilliseconds,
          maxSessionLifetimeInMilliseconds: expiryConfiguration.maxSessionLifetimeInMilliseconds,
        });
      } catch (error) {
        next(error);
      }
    });
  }

  private setupStubRoutes(
    app: Application,
    ssoConfiguration: SsoConfiguration,
    routesConfiguration: RoutesConfiguration,
    expiryConfiguration: ExpiryConfiguration,
    opalUserServiceUrl: string,
  ): void {
    // LOGIN
    app.get(ssoConfiguration.login, (req: Request, res: Response, next: NextFunction) => ssoLoginStub(req, res, next));

    // LOGIN CALLBACK
    app.get(ssoConfiguration.loginCallback, (req: Request, res: Response, next: NextFunction) =>
      ssoLoginCallbackStub(req, res, next, opalUserServiceUrl, expiryConfiguration.maxSessionLifetimeInMilliseconds),
    );

    // LOGOUT
    app.get(ssoConfiguration.logout, (req: Request, res: Response, next: NextFunction) =>
      ssoLogoutCallbackStub(req, res, next, routesConfiguration.prefix),
    );

    // LOGOUT CALLBACK
    app.get(ssoConfiguration.logoutCallback, (req: Request, res: Response, next: NextFunction) =>
      ssoLogoutCallbackStub(req, res, next, routesConfiguration.prefix),
    );

    // AUTHENTICATED
    app.get(ssoConfiguration.authenticated, (req: Request, res: Response) =>
      ssoAuthenticated(req, res, expiryConfiguration.maxSessionLifetimeInMilliseconds),
    );
  }

  private setupUserStateRoute(
    app: Application,
    userStateConfiguration: UserStateConfiguration,
    opalUserServiceConfig: OpalUserServiceConfig,
    opalUserServiceUrl: string,
    maxSessionLifetimeInMilliseconds?: number,
  ): void {
    app.get(userStateConfiguration.routePath, (req: Request, res: Response) =>
      getUserState({
        app,
        opalUserServiceConfig,
        opalUserServiceUrl,
        req,
        res,
        userStateConfiguration,
        maxSessionLifetimeInMilliseconds,
      }),
    );
  }

  public enableFor({
    app,
    ssoEnabled,
    expiryConfiguration,
    routesConfiguration,
    sessionConfiguration,
    ssoConfiguration,
    opalUserServiceConfig,
    userStateConfiguration,
    proxyConfiguration,
  }: EnableRoutesOptions): void {
    // Declare use of body-parser AFTER the use of proxy https://github.com/villadora/express-http-proxy
    app.use(bodyParser.json());
    app.use(bodyParser.urlencoded({ extended: false }));

    const opalUserServiceUrl = this.requireConfiguredUrl(proxyConfiguration.opalUserServiceUrl, 'opalUserServiceUrl');

    if (ssoEnabled) {
      this.setupSSORoutes(
        app,
        ssoConfiguration,
        routesConfiguration,
        expiryConfiguration,
        opalUserServiceConfig,
        userStateConfiguration,
        opalUserServiceUrl,
      );
    } else {
      this.setupStubRoutes(app, ssoConfiguration, routesConfiguration, expiryConfiguration, opalUserServiceUrl);
    }

    this.setupUserStateRoute(
      app,
      userStateConfiguration,
      opalUserServiceConfig,
      opalUserServiceUrl,
      expiryConfiguration.maxSessionLifetimeInMilliseconds,
    );

    app.get(sessionConfiguration.sessionExpiryUrl, (req: Request, res: Response) =>
      sessionExpiry(
        req,
        res,
        expiryConfiguration.testMode,
        expiryConfiguration.expiryTimeInMilliseconds,
        expiryConfiguration.warningThresholdInMilliseconds,
        expiryConfiguration.maxSessionLifetimeInMilliseconds,
      ),
    );
  }
}
