import { Request, Response } from 'express';
import { DateTime } from 'luxon';
import { Jwt } from '../../utils/index.js';
import readSessionTiming from './read-session-timing.js';
import { DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS } from './session-lifetime.js';

const sessionExpiry = async (
  req: Request,
  res: Response,
  testMode: boolean,
  expiryTimeInMilliseconds: number,
  warningThresholdInMilliseconds: number,
  maxSessionLifetimeInMilliseconds = DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS,
) => {
  const session = await readSessionTiming(req, maxSessionLifetimeInMilliseconds, testMode, expiryTimeInMilliseconds);
  const accessToken = session?.securityToken?.access_token;
  const absoluteExpiresAt = session?.absoluteExpiresAt;
  if (accessToken) {
    const payload = Jwt.parseJwt(accessToken);
    let tokenExpiry =
      testMode && session.testExpiry ? DateTime.fromISO(session.testExpiry) : DateTime.fromMillis(payload.exp * 1000);
    const absoluteExpiry = absoluteExpiresAt ? DateTime.fromISO(absoluteExpiresAt) : null;
    if (absoluteExpiry?.isValid && absoluteExpiry < tokenExpiry) {
      tokenExpiry = absoluteExpiry;
    }
    const jwtExpiry = tokenExpiry.toISO();

    res.status(200).send({
      expiry: jwtExpiry,
      absoluteExpiry: absoluteExpiresAt ?? null,
      warningThresholdInMilliseconds: warningThresholdInMilliseconds,
    });
  } else {
    res.status(200).send({
      expiry: null,
      absoluteExpiry: null,
      warningThresholdInMilliseconds: null,
    });
  }
};

export default sessionExpiry;
