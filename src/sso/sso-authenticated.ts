import type { Request, Response } from 'express';
import { LOGIN_HEADER, requestCredential } from './protected-request.js';
import { csrfRecovery } from './renewable-session.js';

/** Preserve the boolean authentication contract for successful and unauthenticated checks. */
export default async function ssoAuthenticatedHandler(req: Request, res: Response): Promise<void> {
  res.header('Cache-Control', 'no-store, must-revalidate');
  const recover = csrfRecovery.get(req.app)?.(req, res);
  const credential = await requestCredential(req, res, { authentication: true, requireLiveRead: !!recover });
  if (!credential || res.destroyed) return;
  recover?.();
  if (credential.loginContext) res.set(LOGIN_HEADER, credential.loginContext);
  res.status(200).send(true);
}
