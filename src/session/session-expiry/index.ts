import { Request, Response } from 'express';
import { DateTime } from 'luxon';
import { Jwt } from '../../utils/index.js';
import ensureSessionDeadline from './ensure-session-deadline.js';
import { DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS } from './session-lifetime.js';

const sessionExpiry = (
  req: Request,
  res: Response,
  testMode: boolean,
  expiryTimeInMilliseconds: number,
  warningThresholdInMilliseconds: number,
  maxSessionLifetimeInMilliseconds = DEFAULT_MAX_SESSION_LIFETIME_IN_MILLISECONDS,
) => {
  const accessToken = req.session.securityToken?.access_token;
  const absoluteExpiresAt = ensureSessionDeadline(req.session, maxSessionLifetimeInMilliseconds);
  if (accessToken) {
    const payload = Jwt.parseJwt(accessToken);
    let tokenExpiry: DateTime;
    if (testMode) {
      tokenExpiry = req.session.testExpiry
        ? DateTime.fromISO(req.session.testExpiry)
        : DateTime.now().plus({ milliseconds: expiryTimeInMilliseconds });
      req.session.testExpiry = tokenExpiry.toISO() ?? undefined;
    } else {
      tokenExpiry = DateTime.fromMillis(payload.exp * 1000);
      delete req.session.testExpiry;
    }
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
