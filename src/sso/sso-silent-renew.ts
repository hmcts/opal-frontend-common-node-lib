import { AuthenticationResult, ConfidentialClientApplication, InteractionRequiredAuthError } from '@azure/msal-node';
import { Request, Response } from 'express';
import 'express-session';
import { Logger } from '@hmcts/nodejs-logging';
import { persistSessionTokenCache } from './session-token-cache.js';

const logger = Logger.getLogger('sso-silent-renew');

export interface SsoSilentRenewOptions {
  req: Request;
  res: Response;
  msalInstance: ConfidentialClientApplication;
  clientId: string;
  testMode: boolean;
  expiryTimeInMilliseconds: number;
}

/**
 * Attempts a server-side silent access-token renewal using the MSAL token cache stored in the server-side session.
 */
export default async function ssoSilentRenew({
  req,
  res,
  msalInstance,
  clientId,
  testMode,
  expiryTimeInMilliseconds,
}: SsoSilentRenewOptions): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');

  const securityToken = req.session.securityToken;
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

  req.session.securityToken = {
    ...securityToken,
    access_token: tokenResponse.accessToken,
  };
  const expiry = testMode
    ? new Date(Date.now() + expiryTimeInMilliseconds).toISOString()
    : tokenResponse.expiresOn.toISOString();
  if (testMode) {
    req.session.testExpiry = expiry;
  } else {
    delete req.session.testExpiry;
  }
  persistSessionTokenCache(req, msalInstance);

  await new Promise<void>((resolve, reject) => {
    req.session.save((error) => (error ? reject(error) : resolve()));
  });

  res.status(200).json({ status: 'renewed', expiry });
}
