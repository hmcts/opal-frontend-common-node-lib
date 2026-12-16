import { DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS } from './session-lifetime.js';

type SessionWithDeadline = { securityToken?: unknown; absoluteExpiresAt?: string };

export default function ensureSessionDeadline(
  session: SessionWithDeadline,
  maxSessionLifetimeInMilliseconds = DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS,
): string | undefined {
  if (session.securityToken && !session.absoluteExpiresAt) {
    const sessionLifetime =
      Number.isFinite(maxSessionLifetimeInMilliseconds) && maxSessionLifetimeInMilliseconds > 0
        ? maxSessionLifetimeInMilliseconds
        : DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS;
    const expiryTime = Date.now() + sessionLifetime;
    const safeExpiryTime = Number.isFinite(new Date(expiryTime).getTime())
      ? expiryTime
      : Date.now() + DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS;
    session.absoluteExpiresAt = new Date(safeExpiryTime).toISOString();
  }

  return session.absoluteExpiresAt;
}
