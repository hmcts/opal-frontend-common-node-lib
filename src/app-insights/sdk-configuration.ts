import { join } from 'node:path';
import type { AzureMonitorOpenTelemetryOptions } from 'applicationinsights';
import { getTelemetryRequire } from './runtime.js';

const configurationContent = 'APPLICATIONINSIGHTS_CONFIGURATION_CONTENT';

type ExceptionConfiguration = Pick<AzureMonitorOpenTelemetryOptions, 'enableAutoCollectExceptions'>;
export type MonitorConfiguration = Pick<
  AzureMonitorOpenTelemetryOptions,
  'instrumentationOptions' | 'azureMonitorExporterOptions'
>;
type VendorConfiguration = { exceptions: ExceptionConfiguration; monitor: MonitorConfiguration };

export function getVendorConfiguration(sdk: object): VendorConfiguration | undefined {
  // Both vendors cache JSON before startup and apply it after the public configuration setters.
  // Resolve their readers from the actual SDK so cached state and relative files are handled identically.
  try {
    const load = getTelemetryRequire();
    const native = load.cache[load.resolve('applicationinsights')];
    const entry =
      native?.exports === sdk
        ? native
        : Object.values(load.cache).find(
            (module) =>
              module?.exports === sdk &&
              module.filename.endsWith(join('applicationinsights', 'out', 'src', 'index.js')),
          );
    if (!entry) return undefined;
    const { createRequire } = process.getBuiltinModule('node:module');
    const sdkRequire = createRequire(entry.filename);
    const monitorRequire = createRequire(sdkRequire.resolve('@azure/monitor-opentelemetry'));
    const { JsonConfig: sdkJson } = sdkRequire('./shared/configuration/jsonConfig.js') as {
      JsonConfig: { getInstance(): ExceptionConfiguration };
    };
    const { JsonConfig: monitorJson } = monitorRequire('./shared/jsonConfig.js') as {
      JsonConfig: { getInstance(): MonitorConfiguration };
    };
    return { exceptions: sdkJson.getInstance(), monitor: monitorJson.getInstance() };
  } catch {
    return undefined;
  }
}

export function withSafeVendorConfiguration(
  configuration: VendorConfiguration | undefined,
  start: () => void,
): boolean {
  if (!configuration) {
    start();
    return true;
  }
  const { exceptions, monitor } = configuration;
  const nativeExceptions = exceptions.enableAutoCollectExceptions;
  const instrumentation = monitor.instrumentationOptions;
  const safeInstrumentation = { ...instrumentation };
  delete safeInstrumentation.http;
  // The public settings supply the redaction hook. Keep JSON from replacing it or enabling native fatal handlers.
  if (!Reflect.set(exceptions, 'enableAutoCollectExceptions', false)) return false;
  try {
    if (!Reflect.set(monitor, 'instrumentationOptions', safeInstrumentation)) return false;
    try {
      start();
      return true;
    } finally {
      monitor.instrumentationOptions = instrumentation;
    }
  } finally {
    exceptions.enableAutoCollectExceptions = nativeExceptions;
  }
}

export function withDefaultConfigurationContent<T>(start: () => T): T {
  const previous = process.env[configurationContent];
  process.env[configurationContent] = '{}';
  try {
    return start();
  } finally {
    if (previous === undefined) delete process.env[configurationContent];
    else process.env[configurationContent] = previous;
  }
}
