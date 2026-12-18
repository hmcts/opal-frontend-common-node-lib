import { ConfidentialClientApplication } from '@azure/msal-node';
import type RoutesConfiguration from '../interfaces/routes-config.js';

export interface SsoConfig extends Pick<
  RoutesConfiguration,
  'clientId' | 'clientSecret' | 'tenantId' | 'microsoftUrl'
> {
  now(): number;
}

export default function ssoConfig(
  clientId: string,
  clientSecret: string,
  tenantId: string,
  microsoftUrl: string,
): ConfidentialClientApplication {
  // Keep MSAL's default no-op logger. Provider diagnostics can contain credential data.
  return new ConfidentialClientApplication({
    auth: { clientId, clientSecret, authority: microsoftUrl + tenantId },
  });
}
