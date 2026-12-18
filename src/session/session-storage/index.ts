import { Logger } from '@hmcts/nodejs-logging';
import SessionStorageConfiguration from '@hmcts/opal-frontend-common-node/interfaces/session-storage-config';
import cookieParser from 'cookie-parser';
import type { Application, Request, Response } from 'express';
import session from 'express-session';
import { createClient } from 'redis';
import FileStoreFactory from 'session-file-store';
import { REDIS_CLIENT_APP_LOCAL_KEY } from '../../constants/redis-client-app-local-key.js';
import { sessionFailure } from '../../sso/protected-request.js';
import { recordSessionLoad, sessionLoad } from '../../sso/renewable-session.js';
import { RenewalSessionStore } from './renewal-session-store.js';

const FileStore = FileStoreFactory(session);
const logger = Logger.getLogger('session-storage');

// A late response must never replace the SID from a newer login.
function protectSessionCookie(res: Response, name: string): void {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = (header, value) => {
    if (header.toLowerCase() === 'set-cookie' && !sessionLoad(res.req)?.publishSid) {
      const cookies = (Array.isArray(value) ? value : [value]).filter(
        (cookie) => !String(cookie).startsWith(name + '='),
      );
      if (!cookies.length) return res;
      return setHeader(header, cookies);
    }
    return setHeader(header, value);
  };
}

export default class SessionStorage {
  private createRedisClient(connectionString: string) {
    try {
      const redisUrl = new URL(connectionString);
      // URL strips tabs and resolves dot segments, so read the database from the original text.
      let database: string | null;
      if (redisUrl.protocol === 'unix:') {
        // Match node-redis's decoding of the socket query.
        const query = /^[^?#]*\?([^#]*)/.exec(connectionString)?.[1];
        database = new URLSearchParams(query).get('db');
      } else {
        const endpoint = /^rediss?:\/\/[^/?#]+(?:\/([^?#]*))?/i.exec(connectionString);
        // A hostless TCP URL would otherwise connect to localhost.
        if (!endpoint || !redisUrl.hostname || redisUrl.port === '0') throw new Error('Invalid Redis endpoint');
        database = endpoint[1] || null;
      }
      if (database !== null && (!/^\d+$/.test(database) || !Number.isSafeInteger(Number(database)))) {
        throw new Error('Invalid Redis database');
      }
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

  private getStore(app: Application, enabled: boolean, connectionString: string, cookieName: string) {
    if (enabled) {
      const client = this.createRedisClient(connectionString);
      client.on('error', () => {
        logger.error('Redis Client Error');
      });

      client.connect().catch(() => {
        process.exit();
      });

      app.locals[REDIS_CLIENT_APP_LOCAL_KEY] = client;
      const store = new RenewalSessionStore(client, cookieName);
      app.locals['renewalSessionStore'] = store;
      return store;
    }

    return new FileStore({ path: '/tmp' });
  }
  public enableFor(app: Application, sessionStorage: SessionStorageConfiguration): void {
    const parse = cookieParser(sessionStorage.secret);
    app.set('trust proxy', 1);

    const cookieName = sessionStorage.prefix || 'connect.sid';
    const store = this.getStore(app, sessionStorage.redisEnabled, sessionStorage.redisConnectionString, cookieName);
    app.use((req: Request, res, next) => {
      if (store instanceof RenewalSessionStore && store.origin) {
        recordSessionLoad(req, parse);
      }
      parse(req, res, next);
    });
    // Routes select real SSO after this middleware is registered. Keep rolling cookies for stub sessions.
    let loadSession: ReturnType<typeof session>;
    app.use((req: Request, res, next) => {
      const sso = store instanceof RenewalSessionStore && !!store.origin;
      loadSession ??= session({
        name: cookieName,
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
      if (sso) {
        protectSessionCookie(res, cookieName);
        // Express verifies the raw SID itself, even if a host parser used a different secret.
        if (sessionLoad(req)?.reparse && req.signedCookies) Reflect.deleteProperty(req.signedCookies, cookieName);
      }
      loadSession(req, res, (error) => {
        // Express skips ordinary handlers on a failed read and can omit req.session on disconnect.
        if (sso && !req.session && !res.headersSent) {
          return sessionFailure(req, res, 'unavailable');
        }
        next(error);
      });
    });
  }
}
