import { Logger } from '@hmcts/nodejs-logging';
import SessionStorageConfiguration from '@hmcts/opal-frontend-common-node/interfaces/session-storage-config';
import cookieParser from 'cookie-parser';
import type { Application, Request } from 'express';
import session from 'express-session';
import { createClient } from 'redis';
import FileStoreFactory from 'session-file-store';
import { REDIS_CLIENT_APP_LOCAL_KEY } from '../../constants/redis-client-app-local-key.js';
import { isWrite, sessionFailure } from '../../sso/protected-request.js';
import { sessionSettings } from '../../sso/renewable-session.js';
import { RenewalSessionStore } from './renewal-session-store.js';

const FileStore = FileStoreFactory(session);
const logger = Logger.getLogger('session-storage');

export default class SessionStorage {
  private createRedisClient(connectionString: string) {
    try {
      const redisUrl = new URL(connectionString);
      const client = createClient({
        url: connectionString,
        socket: {
          reconnectStrategy: function (retries) {
            if (retries > 20) {
              logger.log('Too many attempts to reconnect. Redis connection was terminated');
              return new Error('Too many retries.');
            } else {
              return retries * 500;
            }
          },
        },
      });
      logger.info('Using Redis session store', `${redisUrl.protocol}//${redisUrl.host}`);
      return client;
    } catch {
      // Neither the URL parser nor the client error should expose a connection string.
      throw new Error('Invalid Redis session configuration');
    }
  }

  private getStore(app: Application, config: SessionStorageConfiguration) {
    if (config.redisEnabled) {
      const client = this.createRedisClient(config.redisConnectionString);
      client.on('error', () => {
        logger.error('Redis Client Error');
      });

      client.connect().catch(() => {
        process.exit();
      });

      app.locals[REDIS_CLIENT_APP_LOCAL_KEY] = client;
      const store = new RenewalSessionStore(client, config.prefix || 'connect.sid');
      app.locals['renewalSessionStore'] = store;
      return store;
    }

    return new FileStore({ path: '/tmp' });
  }
  public enableFor(app: Application, sessionStorage: SessionStorageConfiguration): void {
    app.use(cookieParser(sessionStorage.secret));
    app.set('trust proxy', 1);

    const store = this.getStore(app, sessionStorage);
    // Routes select real SSO after this middleware is registered. Keep rolling cookies for stub sessions.
    let loadSession: ReturnType<typeof session>;
    app.use((req: Request, res, next) => {
      const sso = sessionSettings(app);
      loadSession ??= session({
        name: sessionStorage.prefix,
        resave: false,
        saveUninitialized: false,
        secret: sessionStorage.secret,
        cookie: {
          httpOnly: true,
          ...(!sso && sessionStorage.maxAge != null && { maxAge: sessionStorage.maxAge }),
          sameSite: sessionStorage.sameSite,
          secure: sessionStorage.secure,
          domain: sessionStorage.domain,
        },
        rolling: !sso,
        store,
      });
      loadSession(req, res, (error) => {
        if (!sso || res.headersSent) return next(error);
        if (error || !req.session) return sessionFailure(req, res, 'unavailable');

        // Report a missing login before a stale CSRF cookie can mask it as a forbidden write.
        const callback = req.method === 'POST' && req.path === sso.loginCallback;
        if (!req.session.renewal && isWrite(req) && !callback) return sessionFailure(req, res, 'sign-in');
        next();
      });
    });
  }
}
