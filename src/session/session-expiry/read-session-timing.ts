import type { Request } from 'express';
import { DateTime } from 'luxon';
import updateExistingSession from '../session-storage/update-existing-session.js';
import ensureSessionDeadline from './ensure-session-deadline.js';

type SessionTiming = Pick<Request['session'], 'securityToken' | 'absoluteExpiresAt' | 'testExpiry'>;

export default async function readSessionTiming(
  req: Request,
  lifetime?: number,
  testMode?: boolean,
  simulatedLifetime?: number,
): Promise<SessionTiming | undefined> {
  const initial = req.session;
  if (!initial?.securityToken?.access_token) return initial;

  const updateTiming = (session: SessionTiming) => {
    if (!session.securityToken?.access_token) return;
    ensureSessionDeadline(session, lifetime);
    if (testMode && !session.testExpiry) {
      session.testExpiry =
        DateTime.now()
          .plus({ milliseconds: simulatedLifetime ?? 0 })
          .toISO() ?? undefined;
    } else if (testMode === false) {
      delete session.testExpiry;
    }
  };

  if (initial.absoluteExpiresAt && (testMode ? initial.testExpiry : testMode !== false || !initial.testExpiry)) {
    return initial;
  }

  // Callers with a plain request object do not have Express automatic session persistence.
  if (!req.sessionStore) {
    updateTiming(initial);
    return initial;
  }

  let updatedSession: SessionTiming | undefined;
  const saved = await updateExistingSession(req.sessionStore, req.sessionID, (current) => {
    if (
      current.securityToken?.access_token !== initial.securityToken?.access_token ||
      current.securityToken?.accountHomeId !== initial.securityToken?.accountHomeId
    ) {
      return undefined;
    }
    updateTiming(current);
    updatedSession = current;
    return current;
  });
  return saved ? updatedSession : undefined;
}
