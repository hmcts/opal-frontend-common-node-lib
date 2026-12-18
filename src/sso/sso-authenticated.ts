import type { Request, Response } from 'express';
import { requestCredential } from './protected-request.js';

/** Preserve the boolean authentication contract for successful and unauthenticated checks. */
export default async function ssoAuthenticatedHandler(req: Request, res: Response): Promise<void> {
  res.header('Cache-Control', 'no-store, must-revalidate');
  const credential = await requestCredential(req, res, { authentication: true });
  if (!credential || res.destroyed) return;
  res.status(200).send(true);
}
