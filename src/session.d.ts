import type { RenewableLogin } from './sso/cache/redis-credential-store.js';
import { SecurityToken } from './interfaces/index.js';

declare module 'express-session' {
  interface SessionData {
    renewal?: RenewableLogin;
    user_state: undefined;
    securityToken: SecurityToken | undefined;
  }
}

export {};
