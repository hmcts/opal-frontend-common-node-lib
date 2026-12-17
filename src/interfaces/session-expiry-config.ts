class ExpiryConfiguration {
  testMode!: boolean;
  expiryTimeInMilliseconds!: number;
  warningThresholdInMilliseconds!: number;
  maxSessionLifetimeInMilliseconds?: number;
}

export default ExpiryConfiguration;
