import type { ConfidentialClientApplication } from '@azure/msal-node';
import type { Request } from 'express';

export function restoreSessionTokenCache(
  req: Pick<Request, 'session'>,
  msalInstance: ConfidentialClientApplication,
): void {
  if (req.session.msalTokenCache) {
    msalInstance.getTokenCache().deserialize(req.session.msalTokenCache);
  }
}

export function persistSessionTokenCache(req: Request, msalInstance: ConfidentialClientApplication): void {
  req.session.msalTokenCache = msalInstance.getTokenCache().serialize();
}
