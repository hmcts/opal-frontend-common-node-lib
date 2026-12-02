import type * as ApplicationInsights from 'applicationinsights';
import type * as Resources from '@opentelemetry/resources';
import type AppInsightConfig from '../interfaces/app-insights-config.js';
import { httpCorrelation, traceFlagsProcessor } from './http-correlation.js';
import { activateHttpInstrumentation, loadTelemetryModule } from './runtime.js';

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

function observeFatalException(error: Error): void {
  try {
    const sdk = loadTelemetryModule<typeof ApplicationInsights>('applicationinsights');
    sdk.defaultClient?.trackException({ exception: error });
  } catch {
    // A telemetry failure must leave Node's fatal error handling intact.
  }
}

export class AppInsights {
  constructor(private readonly sdk?: AppInsightsSdk) {}

  enable(enabled: boolean, connectionString: string | null, cloudRoleName: string | null): AppInsightConfig {
    if (enabled && connectionString) {
      const useDefaultSdk = this.sdk === undefined;
      if (useDefaultSdk) {
        // Keep the library's explicit SDK configuration, including fatal error handling.
        process.env['APPLICATIONINSIGHTS_CONFIGURATION_CONTENT'] = '{}';
      }
      const sdk = this.sdk ?? loadTelemetryModule<typeof ApplicationInsights>('applicationinsights');
      const configuration = sdk
        .setup(connectionString)
        .setDistributedTracingMode(sdk.DistributedTracingModes.AI_AND_W3C)
        .setAutoCollectRequests(true)
        .setAutoCollectPerformance(true, false)
        .setAutoCollectExceptions(!useDefaultSdk)
        .setAutoCollectDependencies(true)
        .setAutoCollectConsole(true, false)
        .setAutoCollectPreAggregatedMetrics(true)
        .setSendLiveMetrics(true)
        .setInternalLogging(false, true)
        .enableWebInstrumentation(false);

      const azureConfiguration = configuration as AppInsightsConfiguration &
        Partial<Pick<typeof ApplicationInsights.Configuration, 'setAzureMonitorOptions'>>;
      if (azureConfiguration.setAzureMonitorOptions) {
        const { resourceFromAttributes } = loadTelemetryModule<typeof Resources>('@opentelemetry/resources');
        azureConfiguration.setAzureMonitorOptions({
          tracesPerSecond: 0,
          resource: cloudRoleName ? resourceFromAttributes({ 'service.name': cloudRoleName }) : undefined,
          spanProcessors: [traceFlagsProcessor],
          // The shim uses this list when applying NO_DIAGNOSTIC_CHANNEL and NO_PATCH_MODULES.
          instrumentationOptions: {
            http: httpCorrelation,
            azureSdk: { enabled: true },
            mongoDb: { enabled: true },
            mySql: { enabled: true },
            postgreSql: { enabled: true },
            redis: { enabled: true },
            redis4: { enabled: true },
          },
        });
      }
      configuration.start();

      if (useDefaultSdk) {
        activateHttpInstrumentation();
        if (!process.listeners('uncaughtExceptionMonitor').includes(observeFatalException)) {
          // The v3 collector handles unhandled rejections, changing Node's default
          // exit behavior. The monitor observes fatal errors without handling them.
          process.on('uncaughtExceptionMonitor', observeFatalException);
        }
      }

      if (cloudRoleName) {
        sdk.defaultClient.context.tags[sdk.defaultClient.context.keys.cloudRole] = cloudRoleName;
      }
      sdk.defaultClient.trackTrace({
        message: 'App insights activated',
      });
    }

    return { enabled, connectionString, cloudRoleName };
  }
}
