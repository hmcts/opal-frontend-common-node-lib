import { Application } from 'express';
import bodyParser from 'body-parser';
import type { NextFunction, Request, Response } from 'express';
import { ssoAuthenticated, ssoLogin, ssoLoginCallback } from '../sso/index.js';
import createMsalInstance from '../sso/sso-configuration.js';
import ssoLogout from '../sso/sso-logout.js';
import { ssoAuthenticatedStub, ssoLogoutCallbackStub, ssoLoginStub, ssoLoginCallbackStub } from '../stubs/sso/index.js';
import sessionExpiry from '../session/session-expiry/index.js';
import ExpiryConfiguration from '../interfaces/session-expiry-config.js';
import RoutesConfiguration from '../interfaces/routes-config.js';
import ProxyConfiguration from '../interfaces/proxy-config.js';
import SsoConfiguration from '../interfaces/sso-config.js';
import SessionConfiguration from '../interfaces/session-config.js';
import ssoLogoutCallback from '../sso/sso-logout-callback.js';
import OpalUserServiceConfig from '../interfaces/opal-user-service-config.js';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import { getUserState } from '../user-state/index.js';
import { configureRenewal, parseSsoCookies } from '../sso/renewable-session.js';
import { requireCredential } from '../sso/protected-request.js';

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
    opalUserServiceConfig: OpalUserServiceConfig,
    userStateConfiguration: UserStateConfiguration,
    opalUserServiceUrl: string,
  ): void {
    if (!routesConfiguration.clientId || !routesConfiguration.clientSecret || !routesConfiguration.tenantId) {
      throw new Error('Missing essential SSO configuration fields: clientId, clientSecret, or tenantId');
    }

    configureRenewal(app, routesConfiguration, ssoConfiguration.loginCallback);

    // SSO CONFIGURATION
    const confidentialClient = createMsalInstance(
      routesConfiguration.clientId,
      routesConfiguration.clientSecret,
      routesConfiguration.tenantId,
      routesConfiguration.microsoftUrl,
    );

    // Express would otherwise run the state-changing GET handlers for HEAD.
    app.head([ssoConfiguration.login, ssoConfiguration.logout], (req, res) => {
      Reflect.deleteProperty(req, 'session');
      res.set('Cache-Control', 'no-store').sendStatus(204);
    });

    // LOGIN
    app.get(ssoConfiguration.login, parseSsoCookies, (req: Request, res: Response) =>
      ssoLogin(req, res, confidentialClient, routesConfiguration),
    );

    // LOGIN CALLBACK
    app.post(ssoConfiguration.loginCallback, parseSsoCookies, (req: Request, res: Response) =>
      ssoLoginCallback({
        req,
        res,
        frontendHostname: routesConfiguration.frontendHostname,
        internalServerErrorPath: routesConfiguration.internalServerErrorPath,
        opalUserServiceConfig,
        opalUserServiceUrl,
        userStateConfiguration,
      }),
    );

    // LOGOUT
    app.get(ssoConfiguration.logout, parseSsoCookies, (req: Request, res: Response) =>
      ssoLogout(
        req,
        res,
        `${routesConfiguration.microsoftUrl}${routesConfiguration.tenantId}`,
        `${routesConfiguration.frontendHostname}${ssoConfiguration.logoutCallback}`,
        userStateConfiguration,
      ),
    );

    // LOGOUT CALLBACK
    app.get(ssoConfiguration.logoutCallback, (_req: Request, res: Response) =>
      ssoLogoutCallback(res, routesConfiguration.frontendHostname),
    );

    // AUTHENTICATED
    app.get(ssoConfiguration.authenticated, (req: Request, res: Response) => ssoAuthenticated(req, res));
  }

  private setupStubRoutes(
    app: Application,
    ssoConfiguration: SsoConfiguration,
    routesConfiguration: RoutesConfiguration,
    opalUserServiceUrl: string,
  ): void {
    // LOGIN
    app.get(ssoConfiguration.login, (req: Request, res: Response, next: NextFunction) => ssoLoginStub(req, res, next));

    // LOGIN CALLBACK
    app.get(ssoConfiguration.loginCallback, (req: Request, res: Response, next: NextFunction) =>
      ssoLoginCallbackStub(req, res, next, opalUserServiceUrl),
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
    app.get(ssoConfiguration.authenticated, (req: Request, res: Response) => ssoAuthenticatedStub(req, res));
  }

  private setupUserStateRoute(
    app: Application,
    userStateConfiguration: UserStateConfiguration,
    opalUserServiceConfig: OpalUserServiceConfig,
    opalUserServiceUrl: string,
  ): void {
    app.get(userStateConfiguration.routePath, requireCredential, (req: Request, res: Response) =>
      getUserState({
        app,
        opalUserServiceConfig,
        opalUserServiceUrl,
        req,
        res,
        userStateConfiguration,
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
        opalUserServiceConfig,
        userStateConfiguration,
        opalUserServiceUrl,
      );
    } else {
      this.setupStubRoutes(app, ssoConfiguration, routesConfiguration, opalUserServiceUrl);
    }

    this.setupUserStateRoute(app, userStateConfiguration, opalUserServiceConfig, opalUserServiceUrl);

    app.get(sessionConfiguration.sessionExpiryUrl, (req: Request, res: Response) =>
      sessionExpiry(
        req,
        res,
        expiryConfiguration.testMode,
        expiryConfiguration.expiryTimeInMilliseconds,
        expiryConfiguration.warningThresholdInMilliseconds,
      ),
    );
  }
}
