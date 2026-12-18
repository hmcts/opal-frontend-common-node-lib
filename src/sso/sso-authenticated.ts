import type { Request, Response } from 'express';
import { LOGIN_HEADER, requestCredential } from './protected-request.js';

/** Preserve the boolean authentication contract for successful and unauthenticated checks. */
export default async function ssoAuthenticatedHandler(req: Request, res: Response): Promise<void> {
  res.header('Cache-Control', 'no-store, must-revalidate');
  const credential = await requestCredential(req, res, { authentication: true });
  if (!credential || res.destroyed) return;
  if (req.method === 'GET') req.csrfToken?.({ overwrite: true });
  if (credential.loginContext) res.set(LOGIN_HEADER, credential.loginContext);
  res.status(200).send(true);
}
