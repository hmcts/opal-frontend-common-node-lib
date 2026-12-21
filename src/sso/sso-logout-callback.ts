import type { Response } from 'express';

// The user may have signed in again while Entra was handling the previous logout.
export default function handleLogoutCallback(res: Response, frontendHostname: string): void {
  res.redirect(frontendHostname);
}
