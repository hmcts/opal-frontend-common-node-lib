import { Request, Response } from 'express';
import { DateTime } from 'luxon';
import { Jwt } from '../../utils/index.js';

const sessionExpiry = (
  req: Request,
  res: Response,
  testMode: boolean,
  expiryTimeInMilliseconds: number,
  warningThresholdInMilliseconds: number,
) => {
  const accessToken = req.session.securityToken?.access_token;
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
    const jwtExpiry = tokenExpiry.toISO();

    res.status(200).send({
      expiry: jwtExpiry,
      warningThresholdInMilliseconds: warningThresholdInMilliseconds,
    });
  } else {
    res.status(200).send({
      expiry: null,
      warningThresholdInMilliseconds: null,
    });
  }
};

export default sessionExpiry;
