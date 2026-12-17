import { Request, Response } from 'express';
import { ConfidentialClientApplication } from '@azure/msal-node';
import 'express-session';
import { SecurityToken } from '../interfaces/index.js';
import { Logger } from '@hmcts/nodejs-logging';
import { persistSessionTokenCache } from './session-token-cache.js';
import isSessionExpired from '../session/session-expiry/is-session-expired.js';
import ensureSessionDeadline from '../session/session-expiry/ensure-session-deadline.js';
import { handleCheckUser } from '../services/opal-user-service.js';
import OpalUserServiceConfiguration from '../interfaces/opal-user-service-config.js';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import { getActiveOperationId } from '../app-insights/operation-id.js';

const logger = Logger.getLogger('sso-login-callback');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SsoLoginCallbackHandlerOptions {
  req: Request;
  res: Response;
  msalInstance: ConfidentialClientApplication;
  ssoLoginCallback: string;
  frontendHostname: string;
  internalServerErrorPath: string;
  clientId: string;
  maxSessionLifetimeInMilliseconds?: number;
  opalUserServiceConfig: OpalUserServiceConfiguration;
  opalUserServiceUrl: string;
  userStateConfiguration?: UserStateConfiguration;
}

/**
 * Handles the SSO login callback by processing the authorization code, acquiring tokens,
 * and managing the user in the Opal User Service. This function is designed to handle
 * transient network errors during token acquisition and ensures proper session management.
 *
 * @returns A promise that resolves when the SSO login callback process is complete.
 *
 * @throws Will throw an error if token acquisition fails after retries or if user validation fails.
 */
export default async function ssoLoginCallbackHandler({
  req,
  res,
  msalInstance,
  ssoLoginCallback,
  frontendHostname,
  internalServerErrorPath,
  clientId,
  maxSessionLifetimeInMilliseconds,
  opalUserServiceConfig,
  opalUserServiceUrl,
  userStateConfiguration,
}: SsoLoginCallbackHandlerOptions): Promise<void> {
  const operationId = getActiveOperationId();

  const internalServerErrorUrl = operationId
    ? `${frontendHostname}${internalServerErrorPath}?operationId=${encodeURIComponent(operationId)}`
    : `${frontendHostname}${internalServerErrorPath}`;

  // Build the token request for MSAL using the auth code returned by the IdP.
  const tokenRequest = {
    code: req.body['code'] as string,
    scopes: [`api://${clientId}/opalinternaluser`],
    redirectUri: `${frontendHostname}${ssoLoginCallback}`,
  };

  logger.info('SSO login callback received');

  if (!tokenRequest.code) {
    logger.warn('Missing authorization code on SSO callback');
    res.redirect(303, internalServerErrorUrl);
    return;
  }

  try {
    // Retry acquireTokenByCode up to 3 times if it fails with a network error
    const maxRetries = 3;
    let response;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        response = await msalInstance.acquireTokenByCode(tokenRequest);
        break;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const isTransient = (e: any) =>
          e?.errorCode === 'network_error' || ['ECONNRESET', 'ETIMEDOUT'].includes(e?.code);
        if (isTransient(err) && attempt < maxRetries) {
          logger.warn(`Network error on acquireTokenByCode, retrying attempt ${attempt}...`);
          await sleep(200 * attempt);
          continue;
        }
        throw err;
      }
    }

    if (!response?.idTokenClaims) {
      throw new Error('Invalid token response.');
    }

    if (!response?.accessToken) throw new Error('No access token in token response');

    const accessToken = response.accessToken;

    logger.info('SSO access token acquired, checking user management state');

    // Validate and manage user in opal-user-service
    const userManagementSuccess = await handleCheckUser(
      opalUserServiceUrl,
      accessToken,
      opalUserServiceConfig,
      userStateConfiguration ? { app: req.app, userStateConfiguration } : undefined,
    );

    if (!userManagementSuccess) {
      logger.error('User management failed after successful token acquisition');
      res.redirect(303, internalServerErrorUrl);
      return;
    }

    logger.info('SSO user management completed successfully');

    const securityToken: SecurityToken = {
      user_state: undefined,
      access_token: accessToken,
      accountHomeId: response.account?.homeAccountId,
    };

    req.session.securityToken = securityToken;
    delete req.session.renewedAccessTokenExpiry;
    if (isSessionExpired(req.session.absoluteExpiresAt)) delete req.session.absoluteExpiresAt;
    ensureSessionDeadline(req.session, maxSessionLifetimeInMilliseconds);
    delete req.session.testExpiry;
    persistSessionTokenCache(req, msalInstance);

    req.session.save(() => {
      logger.info('SSO login callback completed, redirecting to frontend');
      res.redirect(frontendHostname);
    });
    return;
  } catch (error) {
    logger.error('Error on SSO Login Callback', {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      errorCode: (error as any)?.errorCode,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      correlationId: (error as any)?.correlationId,
    });

    res.redirect(303, internalServerErrorUrl);
  }
}
