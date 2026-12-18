import type { Response } from 'express';
import { loginRedirect } from './renewable-session.js';

// The user may have signed in again while Entra was handling the previous logout.
export default function handleLogoutCallback(res: Response, frontendHostname: string): void {
  loginRedirect(res, frontendHostname);
}
