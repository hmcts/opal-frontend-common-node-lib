class SessionStorageConfiguration {
  secret!: string;
  prefix!: string;
  /** Stub sessions only. Real SSO always issues a browser-session cookie. */
  maxAge?: number | null;
  sameSite!: boolean;
  secure!: boolean;
  domain!: string;
  redisEnabled!: boolean;
  redisConnectionString!: string;
}

export default SessionStorageConfiguration;
