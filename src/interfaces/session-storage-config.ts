class SessionStorageConfiguration {
  secret!: string;
  prefix!: string;
  maxAge!: number;
  sameSite!: boolean | 'none' | 'lax' | 'strict';
  secure!: boolean;
  domain!: string;
  redisEnabled!: boolean;
  redisConnectionString!: string;
}

export default SessionStorageConfiguration;
