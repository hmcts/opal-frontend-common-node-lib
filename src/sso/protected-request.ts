import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { resolveOperationId } from '../proxy/utils/operation-id.js';
import { Jwt } from '../utils/jwt.js';
import { hasLifetime, resolveCredential } from './resolve-credential.js';
import { sessionSettings } from './renewable-session.js';

export const LOGIN_HEADER = 'x-opal-login';
export const SESSION_HEADER = 'x-opal-session';

type Failure = 'unavailable' | 'sign-in' | 'changed';
type Credential = { bearer: string; expiresAtMs?: number; loginContext?: string };

// Keep the bearer out of Express session writes, application locals and SSR response data.
const resolved = new WeakMap<IncomingMessage, Credential>();

export function isWrite(req: Request): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
}

export function sessionFailure(req: Request, res: Response, reason: Failure, authentication = false): undefined {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const status = reason === 'unavailable' ? 503 : 401;
  res.status(status).set(SESSION_HEADER, reason).set('Cache-Control', 'no-store');
  if (authentication && status === 401) {
    res.send(false);
    return;
  }
  res.type('application/problem+json').send({
    title: status === 503 ? 'Service Unavailable' : 'Unauthorized',
    status,
    detail: 'Unable to verify the current session.',
    retriable: false,
    operation_id: resolveOperationId(req),
  });
}

export function dispatchBlockReason(
  req: Request,
  res: Response,
  credential: Credential,
): Failure | 'disconnected' | undefined {
  if (req.readableAborted || res.destroyed || res.writableEnded || req.socket.destroyed) return 'disconnected';
  if (credential.expiresAtMs !== undefined) {
    return hasLifetime(credential.expiresAtMs, Date.now()) ? undefined : 'unavailable';
  }
  return sessionSettings(req.app) && Jwt.isJwtExpired(credential.bearer) ? 'sign-in' : undefined;
}

export function canDispatch(req: Request, res: Response, credential: Credential): boolean {
  const reason = dispatchBlockReason(req, res, credential);
  if (reason && reason !== 'disconnected') sessionFailure(req, res, reason);
  return !reason;
}

export function proxyCredential(req: IncomingMessage): Credential | undefined {
  return resolved.get(req);
}

function rejectMissingLogin(req: Request, res: Response, authentication: boolean): undefined {
  if (sessionSettings(req.app)) return sessionFailure(req, res, 'sign-in', authentication);
  if (authentication) res.status(401).send(false);
  else res.sendStatus(401);
  return;
}

async function accessOnlyCredential(
  req: Request,
  res: Response,
  authentication: boolean,
  requireLiveRead: boolean,
): Promise<Credential | undefined> {
  const bearer = req.session?.securityToken?.access_token;
  if (!bearer || Jwt.isJwtExpired(bearer)) return rejectMissingLogin(req, res, authentication);

  const settings = sessionSettings(req.app);
  if (settings && req.get(LOGIN_HEADER) !== undefined) return sessionFailure(req, res, 'changed', authentication);
  if (settings && (isWrite(req) || requireLiveRead)) {
    // An access-only session can also disappear while the proxy reads the body.
    try {
      const live = await settings.store.get(req.sessionID);
      if (!live) return sessionFailure(req, res, 'sign-in', authentication);
      if (live.renewal || live.securityToken?.access_token !== bearer)
        return sessionFailure(req, res, 'changed', authentication);
    } catch {
      return sessionFailure(req, res, 'unavailable', authentication);
    }
  }
  const legacy = { bearer };
  resolved.set(req, legacy);
  return legacy;
}

export async function requestCredential(
  req: Request,
  res: Response,
  { authentication = false, requireLiveRead = false }: { authentication?: boolean; requireLiveRead?: boolean } = {},
): Promise<Credential | undefined> {
  const cached = resolved.get(req);
  if (cached && !requireLiveRead) return cached;
  const login = req.session?.renewal;
  if (!login) return accessOnlyCredential(req, res, authentication, requireLiveRead);

  const settings = sessionSettings(req.app);
  if (!settings || !req.sessionID) return sessionFailure(req, res, 'unavailable', authentication);
  const supplied = req.get(LOGIN_HEADER);
  const write = isWrite(req);
  if ((write || supplied !== undefined) && supplied !== login.loginContext) {
    return sessionFailure(req, res, 'changed', authentication);
  }
  // Writes and CSRF recovery require a live login even with a warm bearer.
  const { store, config, origin } = settings;
  const binding = { key: store.prefix + req.sessionID, origin, loginContext: login.loginContext };
  const result = await resolveCredential(
    binding,
    { ...config, store: store.credentials },
    login,
    write || requireLiveRead,
  );
  if (result.kind !== 'ready') {
    return sessionFailure(req, res, result.kind === 'identity-changed' ? 'changed' : result.kind, authentication);
  }
  const credential = { bearer: result.bearer, expiresAtMs: result.expiresAtMs, loginContext: login.loginContext };
  resolved.set(req, credential);
  return credential;
}

export async function requireCredential(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!sessionSettings(req.app) && !req.session?.renewal) return next();
  const credential = await requestCredential(req, res);
  if (credential && canDispatch(req, res, credential)) next();
}
