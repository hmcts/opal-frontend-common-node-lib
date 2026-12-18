import { types } from 'node:util';
import type * as ApplicationInsights from 'applicationinsights';
import type * as Resources from '@opentelemetry/resources';
import type AppInsightConfig from '../interfaces/app-insights-config.js';
import {
  enableApplicationLogCollection,
  getApplicationLogLevel,
  restoreApplicationLogLevel,
} from './application-logs.js';
import { enableFatalExceptionTracking } from './fatal-exception.js';
import { httpCorrelation, traceFlagsProcessor } from './http-correlation.js';
import { activateHttpInstrumentation, loadTelemetryModule } from './runtime.js';
import {
  getVendorConfiguration,
  type MonitorConfiguration,
  withDefaultConfigurationContent,
  withSafeVendorConfiguration,
} from './sdk-configuration.js';

type AppInsightsConfiguration = {
  setDistributedTracingMode: (mode: number) => AppInsightsConfiguration;
  setAutoCollectRequests: (enabled: boolean) => AppInsightsConfiguration;
  setAutoCollectPerformance: (enabled: boolean, collectExtendedMetrics: boolean) => AppInsightsConfiguration;
  setAutoCollectExceptions: (enabled: boolean) => AppInsightsConfiguration;
  setAutoCollectDependencies: (enabled: boolean) => AppInsightsConfiguration;
  setAutoCollectConsole: (enabled: boolean, collectConsoleLog: boolean) => AppInsightsConfiguration;
  setAutoCollectPreAggregatedMetrics: (enabled: boolean) => AppInsightsConfiguration;
  setSendLiveMetrics: (enabled: boolean) => AppInsightsConfiguration;
  setInternalLogging: (enabled: boolean, enableDebugLogging: boolean) => AppInsightsConfiguration;
  enableWebInstrumentation: (enabled: boolean) => AppInsightsConfiguration;
  start: () => unknown;
};

type AppInsightsSdk = {
  DistributedTracingModes: {
    AI_AND_W3C: number;
  };
  setup: (connectionString: string) => AppInsightsConfiguration;
  defaultClient: {
    context: {
      tags: Record<string, string>;
      keys: {
        cloudRole: string;
      };
    };
    trackTrace: (telemetry: { message: string }) => void;
  };
};

type AzureConfiguration = AppInsightsConfiguration &
  Partial<Pick<typeof ApplicationInsights.Configuration, 'setAzureMonitorOptions'>>;
type AzureClient = ApplicationInsights.TelemetryClient;
type AzureClientStartup = { _isInitialized?: unknown; _logApi?: unknown };
const fatalReplayStops = new WeakMap<AzureClient, () => Promise<void>>();
const unsupportedSdk =
  'Unable to verify the Application Insights v3 SDK. Pass the applicationinsights module directly to AppInsights.';

function resolveSdk(supplied?: AppInsightsSdk): AppInsightsSdk {
  if (!supplied) return loadTelemetryModule<typeof ApplicationInsights>('applicationinsights');
  if (!types.isModuleNamespaceObject(supplied)) return supplied;
  // An ESM namespace snapshots the CJS defaultClient before setup. Use its live CJS export.
  const commonJsSdk = (supplied as AppInsightsSdk & { default?: AppInsightsSdk }).default;
  return commonJsSdk ?? supplied;
}

function getAzureClient(sdk: AppInsightsSdk): AzureClient | undefined {
  const client = sdk.defaultClient as Partial<AzureClient> | undefined;
  if (typeof client?.config?.parseConfig === 'function' && typeof client.shutdown === 'function') {
    return client as AzureClient;
  }
  return undefined;
}

function declineStartup(message: string): false {
  process.emitWarning(message, { code: 'OPAL_APPLICATION_INSIGHTS' });
  return false;
}

function getAzureClientStartup(client: AzureClient): AzureClientStartup {
  // v3 sets its initialization flag before installing the SDK and never resets it on shutdown.
  return client as unknown as AzureClientStartup;
}

function canInitializeAzureClient(client: AzureClient | undefined): boolean {
  if (!client) return true;
  const { _isInitialized } = getAzureClientStartup(client);
  if (_isInitialized === false) return true;
  if (_isInitialized === true) {
    return declineStartup(
      'Application Insights v3 is already initialized. Dispose it before calling AppInsights.enable().',
    );
  }
  return declineStartup(unsupportedSdk);
}

function didInitializeAzureClient(sdk: AppInsightsSdk, client: AzureClient): boolean {
  const { _isInitialized, _logApi } = getAzureClientStartup(client);
  // The v3 shim marks initialization attempted before it creates its logger.
  return sdk.defaultClient === client && _isInitialized === true && Boolean(_logApi);
}

function startAzureTelemetry(
  client: AzureClient,
  cloudRoleName: string | null,
  applicationLogLevel: string | undefined,
  monitorConfiguration: MonitorConfiguration,
): void {
  const { instrumentationOptions, azureMonitorExporterOptions } = client.config.parseConfig();
  activateHttpInstrumentation(instrumentationOptions?.http);
  const winston = monitorConfiguration.instrumentationOptions?.winston ?? instrumentationOptions?.winston;
  enableApplicationLogCollection(client, applicationLogLevel, winston?.enabled !== false);
  const effectiveExporterOptions = {
    ...azureMonitorExporterOptions,
    ...monitorConfiguration.azureMonitorExporterOptions,
  };
  const stop = enableFatalExceptionTracking(
    {
      ...effectiveExporterOptions,
      connectionString:
        effectiveExporterOptions.connectionString || process.env['APPLICATIONINSIGHTS_CONNECTION_STRING'],
    },
    cloudRoleName,
  );
  if (stop) fatalReplayStops.set(client, stop);
}

function configureAzureMonitoring(
  configuration: AzureConfiguration,
  client: AzureClient,
  cloudRoleName: string | null,
  monitor: MonitorConfiguration,
): boolean {
  const { setAzureMonitorOptions } = configuration;
  if (typeof setAzureMonitorOptions !== 'function') return declineStartup(unsupportedSdk);

  const http = monitor.instrumentationOptions?.http;
  const { resourceFromAttributes } = loadTelemetryModule<typeof Resources>('@opentelemetry/resources');
  // Redis arguments can include an entire session. Only the command belongs in a dependency span.
  const redisOptions = { dbStatementSerializer: (command: string) => command };
  setAzureMonitorOptions.call(configuration, {
    tracesPerSecond: 0,
    resource: cloudRoleName ? resourceFromAttributes({ 'service.name': cloudRoleName }) : undefined,
    spanProcessors: [
      {
        ...traceFlagsProcessor,
        async shutdown() {
          await fatalReplayStops.get(client)?.();
        },
      },
    ],
    // The shim uses this list when applying NO_DIAGNOSTIC_CHANNEL and NO_PATCH_MODULES.
    instrumentationOptions: {
      http: { ...http, ...httpCorrelation, enabled: http === undefined ? httpCorrelation.enabled : !!http?.enabled },
      azureSdk: { enabled: true },
      mongoDb: { enabled: true },
      mySql: { enabled: true },
      postgreSql: { enabled: true },
      redis: { ...redisOptions, enabled: monitor.instrumentationOptions?.redis?.enabled ?? true },
      redis4: { ...redisOptions, enabled: monitor.instrumentationOptions?.redis4?.enabled ?? true },
    },
  });
  return true;
}

function startSdk(sdk: AppInsightsSdk, connectionString: string, cloudRoleName: string | null): boolean {
  // A structural adapter can hide the v3 methods while still starting the v3 SDK.
  const vendorConfiguration = getVendorConfiguration(sdk);
  if (!vendorConfiguration) return declineStartup(unsupportedSdk);
  if (!canInitializeAzureClient(getAzureClient(sdk))) return false;
  const setup = sdk.setup(connectionString) as AzureConfiguration;
  const client = getAzureClient(sdk);
  if (!client) return declineStartup(unsupportedSdk);
  if (!canInitializeAzureClient(client)) return false;
  const configuration = setup
    .setDistributedTracingMode(sdk.DistributedTracingModes.AI_AND_W3C)
    .setAutoCollectRequests(true)
    .setAutoCollectPerformance(true, false)
    .setAutoCollectExceptions(false)
    .setAutoCollectDependencies(true)
    .setAutoCollectConsole(true, false)
    .setAutoCollectPreAggregatedMetrics(true)
    .setSendLiveMetrics(true)
    .setInternalLogging(false, true)
    .enableWebInstrumentation(false) as AzureConfiguration;

  if (!configureAzureMonitoring(configuration, client, cloudRoleName, vendorConfiguration.monitor)) return false;
  const applicationLogLevel = getApplicationLogLevel();
  try {
    if (!withSafeVendorConfiguration(vendorConfiguration, () => configuration.start())) {
      return declineStartup('Unable to install Application Insights v3 startup safeguards.');
    }
    if (!didInitializeAzureClient(sdk, client)) {
      return declineStartup('Application Insights v3 did not complete initialization.');
    }

    if (cloudRoleName) {
      sdk.defaultClient.context.tags[sdk.defaultClient.context.keys.cloudRole] = cloudRoleName;
    }
    startAzureTelemetry(client, cloudRoleName, applicationLogLevel, vendorConfiguration.monitor);
  } finally {
    restoreApplicationLogLevel(applicationLogLevel);
  }
  sdk.defaultClient.trackTrace({
    message: 'App insights activated',
  });
  return true;
}

export class AppInsights {
  constructor(private readonly sdk?: AppInsightsSdk) {}

  enable(enabled: boolean, connectionString: string | null, cloudRoleName: string | null): AppInsightConfig {
    const config = { enabled, connectionString, cloudRoleName };
    if (!enabled || !connectionString) return config;
    if (process.env['OTEL_SDK_DISABLED']?.trim().toLowerCase() === 'true') return { ...config, enabled: false };

    const start = () => startSdk(resolveSdk(this.sdk), connectionString, cloudRoleName);
    const started = this.sdk ? start() : withDefaultConfigurationContent(start);
    return { ...config, enabled: started };
  }
}
