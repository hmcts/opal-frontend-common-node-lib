import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { getActiveOperationId } from '../app-insights/operation-id.js';
import type OpalUserServiceConfiguration from '../interfaces/opal-user-service-config.js';
import type UserStateConfiguration from '../interfaces/user-state-config.js';
import { handleCheckUser } from '../services/opal-user-service.js';
import { sessionSettings } from './renewable-session.js';
import { acquireLoginCredentials } from './resolve-credential.js';

interface SsoLoginCallbackHandlerOptions {
  req: Request;
  res: Response;
  frontendHostname: string;
  internalServerErrorPath: string;
  opalUserServiceConfig: OpalUserServiceConfiguration;
  opalUserServiceUrl: string;
  userStateConfiguration: UserStateConfiguration;
}

export default async function ssoLoginCallbackHandler({
  req,
  res,
  frontendHostname,
  internalServerErrorPath,
  opalUserServiceConfig,
  opalUserServiceUrl,
  userStateConfiguration,
}: SsoLoginCallbackHandlerOptions): Promise<void> {
  try {
    const settings = sessionSettings(req.app);
    const code: unknown = req.body?.code;
    if (!settings || typeof code !== 'string' || !code.trim()) throw new Error('Missing login response');
    const { config, loginCallback, origin, store } = settings;
    const credentials = await acquireLoginCredentials(code, frontendHostname + loginCallback, config);
    const allowed = await handleCheckUser(opalUserServiceUrl, credentials.accessToken, opalUserServiceConfig, {
      app: req.app,
      userStateConfiguration,
    });
    if (!allowed) throw new Error('User check failed');

    const renewal = { origin, loginContext: randomUUID(), version: 1, credentials };
    const { cookie, renewal: previous } = req.session;
    await store.createLogin(req.sessionID, { cookie, renewal }, previous?.loginContext);
    req.session.renewal = renewal;
    res.redirect(frontendHostname);
  } catch {
    const operationId = getActiveOperationId();
    const query = operationId ? '?operationId=' + encodeURIComponent(operationId) : '';
    res.redirect(303, frontendHostname + internalServerErrorPath + query);
  }
}
