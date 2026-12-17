import { AuthenticationResult, ConfidentialClientApplication, InteractionRequiredAuthError } from '@azure/msal-node';
import { Request, Response } from 'express';
import { Logger } from '@hmcts/nodejs-logging';
import updateExistingSession from '../session/session-storage/update-existing-session.js';
import isSessionExpired from '../session/session-expiry/is-session-expired.js';
import ensureSessionDeadline from '../session/session-expiry/ensure-session-deadline.js';
import { DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS } from '../session/session-expiry/session-lifetime.js';

const logger = Logger.getLogger('sso-silent-renew');

export interface SsoSilentRenewOptions {
  req: Request;
  session?: Request['session'];
  res: Response;
  msalInstance: ConfidentialClientApplication;
  clientId: string;
  testMode: boolean;
  expiryTimeInMilliseconds: number;
  maxSessionLifetimeInMilliseconds?: number;
}

/**
 * Attempts a server-side silent access-token renewal using the MSAL token cache stored in the server-side session.
 */
export default async function ssoSilentRenew({
  req,
  session = req.session,
  res,
  msalInstance,
  clientId,
  testMode,
  expiryTimeInMilliseconds,
  maxSessionLifetimeInMilliseconds = DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS,
}: SsoSilentRenewOptions): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');

  const absoluteExpiresAt = ensureSessionDeadline({ ...session }, maxSessionLifetimeInMilliseconds);
  if (isSessionExpired(absoluteExpiresAt)) {
    res.status(200).json({ status: 'session-expired' });
    return;
  }

  const securityToken = session.securityToken;
  const accountHomeId = securityToken?.accountHomeId;

  if (!securityToken || !accountHomeId) {
    res.status(200).json({ status: 'interaction-required' });
    return;
  }

  const account = await msalInstance.getTokenCache().getAccountByHomeId(accountHomeId);
  if (!account) {
    res.status(200).json({ status: 'interaction-required' });
    return;
  }

  let tokenResponse: AuthenticationResult | null = null;

  try {
    tokenResponse = await msalInstance.acquireTokenSilent({
      account,
      scopes: [`api://${clientId}/opalinternaluser`],
      forceRefresh: true,
    });
  } catch (error) {
    if (error instanceof InteractionRequiredAuthError) {
      res.status(200).json({ status: 'interaction-required' });
      return;
    }

    logger.warn('Silent SSO token renewal failed');
    throw error;
  }

  if (!tokenResponse?.accessToken || !tokenResponse.expiresOn) {
    throw new Error('MSAL did not return an access token expiry');
  }

  if (isSessionExpired(absoluteExpiresAt)) {
    res.status(200).json({ status: 'session-expired' });
    return;
  }

  const renewedAccessToken = tokenResponse.accessToken;
  let expiry = testMode
    ? new Date(Date.now() + expiryTimeInMilliseconds).toISOString()
    : tokenResponse.expiresOn.toISOString();
  const msalTokenCache = msalInstance.getTokenCache().serialize();
  let savedDeadline = absoluteExpiresAt;

  const updated = await updateExistingSession(req.sessionStore, req.sessionID, (current) => {
    const currentToken = current.securityToken;
    if (!currentToken) return undefined;
    if (currentToken.access_token !== securityToken.access_token || currentToken.accountHomeId !== accountHomeId) {
      throw new Error('Session credentials changed during silent renewal');
    }

    savedDeadline = current.absoluteExpiresAt ?? absoluteExpiresAt;
    if (isSessionExpired(savedDeadline)) return undefined;
    if (savedDeadline && Date.parse(savedDeadline) < Date.parse(expiry)) expiry = savedDeadline;

    current.absoluteExpiresAt = savedDeadline;
    current.securityToken = { ...currentToken, access_token: renewedAccessToken };
    current.msalTokenCache = msalTokenCache;
    if (testMode) {
      current.testExpiry = expiry;
    } else {
      delete current.testExpiry;
    }
    return current;
  });

  if (!updated) {
    res.status(200).json({ status: 'session-expired' });
    return;
  }
  res.status(200).json({ status: 'renewed', expiry, absoluteExpiry: savedDeadline ?? null });
}
