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
const fatalReplayStops = new WeakMap<AzureClient, () => Promise<void>>();

function resolveSdk(supplied?: AppInsightsSdk): AppInsightsSdk {
  if (!supplied) return loadTelemetryModule<typeof ApplicationInsights>('applicationinsights');
  // An ESM namespace snapshots the CJS defaultClient before setup. Use its live CJS export.
  const commonJsSdk = (supplied as AppInsightsSdk & { default?: AppInsightsSdk }).default;
  return commonJsSdk?.setup === supplied.setup ? commonJsSdk : supplied;
}

function getAzureClient(sdk: AppInsightsSdk, configuration: AzureConfiguration): AzureClient | undefined {
  const client = sdk.defaultClient as Partial<AzureClient> | undefined;
  if (
    typeof configuration.setAzureMonitorOptions === 'function' &&
    typeof client?.config?.parseConfig === 'function' &&
    typeof client.shutdown === 'function'
  ) {
    return client as AzureClient;
  }
  return undefined;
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

function startSdk(sdk: AppInsightsSdk, connectionString: string, cloudRoleName: string | null): boolean {
  const setup = sdk.setup(connectionString) as AzureConfiguration;
  const client = getAzureClient(sdk, setup);
  const vendorConfiguration = client ? getVendorConfiguration(sdk) : undefined;
  // Starting v3 without its safeguards could expose query data or alter fatal exit behavior.
  if (client && !vendorConfiguration) return false;
  const http = vendorConfiguration?.monitor.instrumentationOptions?.http;
  const configuration = setup
    .setDistributedTracingMode(sdk.DistributedTracingModes.AI_AND_W3C)
    .setAutoCollectRequests(true)
    .setAutoCollectPerformance(true, false)
    .setAutoCollectExceptions(!client)
    .setAutoCollectDependencies(true)
    .setAutoCollectConsole(true, false)
    .setAutoCollectPreAggregatedMetrics(true)
    .setSendLiveMetrics(true)
    .setInternalLogging(false, true)
    .enableWebInstrumentation(false) as AzureConfiguration;

  if (configuration.setAzureMonitorOptions) {
    const { resourceFromAttributes } = loadTelemetryModule<typeof Resources>('@opentelemetry/resources');
    configuration.setAzureMonitorOptions({
      tracesPerSecond: 0,
      resource: cloudRoleName ? resourceFromAttributes({ 'service.name': cloudRoleName }) : undefined,
      spanProcessors: [
        {
          ...traceFlagsProcessor,
          async shutdown() {
            if (client) await fatalReplayStops.get(client)?.();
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
        redis: { enabled: true },
        redis4: { enabled: true },
      },
    });
  }
  const applicationLogLevel = getApplicationLogLevel();
  try {
    if (!withSafeVendorConfiguration(vendorConfiguration, () => configuration.start())) return false;

    if (cloudRoleName) {
      sdk.defaultClient.context.tags[sdk.defaultClient.context.keys.cloudRole] = cloudRoleName;
    }
    if (client && vendorConfiguration)
      startAzureTelemetry(client, cloudRoleName, applicationLogLevel, vendorConfiguration.monitor);
  } finally {
    if (client) restoreApplicationLogLevel(applicationLogLevel);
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
    if (!enabled || !connectionString || process.env['OTEL_SDK_DISABLED']?.trim().toLowerCase() === 'true')
      return config;

    const start = () => startSdk(resolveSdk(this.sdk), connectionString, cloudRoleName);
    const started = this.sdk ? start() : withDefaultConfigurationContent(start);
    return { ...config, enabled: started };
  }
}
