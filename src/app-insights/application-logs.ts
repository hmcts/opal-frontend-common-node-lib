import { Logger } from '@hmcts/nodejs-logging';
import type { TelemetryClient } from 'applicationinsights';

const applicationLogCollection = Symbol.for('hmcts.opal.applicationInsights.winston2');
const loggingLevelEnv = 'APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL';
const severities = new Map([
  ['error', { severity: 'Error', priority: 0 }],
  ['warn', { severity: 'Warning', priority: 1 }],
  ['info', { severity: 'Information', priority: 2 }],
  ['verbose', { severity: 'Verbose', priority: 3 }],
  ['debug', { severity: 'Verbose', priority: 4 }],
  ['silly', { severity: 'Verbose', priority: 5 }],
]);
// Azure Monitor maps VERBOSE to OpenTelemetry TRACE, which includes every Winston level.
const loggingThresholds = new Map([
  ['ERROR', 0],
  ['WARN', 1],
  ['INFO', 2],
  ['DEBUG', 4],
]);

type ApplicationLogClient = Pick<TelemetryClient, 'trackTrace'>;
type LogCollection = { client: ApplicationLogClient; maximumPriority: number };
type LogBridge = { collection: LogCollection | undefined };

type ConsoleTransport = {
  [applicationLogCollection]?: LogBridge | true;
  label: string | null;
  timestamp: () => string;
  silent: boolean;
  log: (
    level: string,
    message: string,
    metadata: unknown,
    callback: (error: Error | null, logged: boolean) => void,
  ) => void;
};

let activeBridge: LogBridge | undefined;

export function getApplicationLogLevel(): string | undefined {
  return process.env[loggingLevelEnv];
}

export function restoreApplicationLogLevel(previous: string | undefined): void {
  // The shim sets this variable for internal diagnostics when no level is configured.
  // Restore the caller's setting once startup has applied that diagnostic default.
  if (previous || getApplicationLogLevel() !== 'WARN') return;
  if (previous === undefined) {
    delete process.env[loggingLevelEnv];
  } else {
    process.env[loggingLevelEnv] = previous;
  }
}

function safeMessage(logger: string, message: string): string {
  if (logger === 'opalApiProxy' && message.startsWith('client ip: ')) {
    return 'client ip: [redacted]';
  }
  if (logger === 'server' && message.startsWith('Unhandled error processing ')) {
    return 'Unhandled error processing request';
  }
  return message;
}

export function enableApplicationLogCollection(
  client: ApplicationLogClient,
  logLevel: string | undefined,
  enabled: boolean,
): void {
  if (!enabled || logLevel === 'NONE') {
    if (activeBridge) activeBridge.collection = undefined;
    return;
  }

  // Use the import shared by the library and Angular's server bundle. A native
  // require could load a second Winston copy and miss the loggers already created.
  const logger = Logger.getLogger('application-insights') as
    { transports?: { console?: ConsoleTransport } } | undefined;
  const transport = logger?.transports?.console;
  if (typeof transport?.timestamp !== 'function') return;
  const { timestamp } = transport;
  const prototype = Object.getPrototypeOf(transport) as ConsoleTransport | null;
  if (!prototype) return;
  const bridge = prototype[applicationLogCollection];
  if (bridge === true) return; // An older copy of the library has already patched the transport.
  const collection = { client, maximumPriority: loggingThresholds.get(logLevel ?? '') ?? Infinity };
  if (bridge) {
    bridge.collection = collection;
    activeBridge = bridge;
    return;
  }
  if (!Object.isExtensible(prototype)) return;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'log');
  if (!descriptor?.writable || typeof descriptor.value !== 'function') return;

  let exporting = false;
  const newBridge: LogBridge = { collection };
  const originalLog = descriptor.value as ConsoleTransport['log'];
  prototype.log = function (level, message, metadata, callback) {
    const current = newBridge.collection;
    const entry = severities.get(level);
    const logger = this.label;
    if (
      !current ||
      exporting ||
      !entry ||
      entry.priority > current.maximumPriority ||
      !logger ||
      this.silent ||
      this.timestamp !== timestamp
    ) {
      return originalLog.call(this, level, message, metadata, callback);
    }

    // Winston 2 invokes the console transport only for logs it has accepted.
    // Mirror successful writes without serializing the original metadata.
    return originalLog.call(this, level, message, metadata, (error, logged) => {
      if (!error && logged && message && current === newBridge.collection) {
        exporting = true;
        try {
          current.client.trackTrace({
            message: safeMessage(logger, message),
            severity: entry.severity,
            properties: { logger, level },
          });
        } catch {
          // Application logging must continue if telemetry fails.
        } finally {
          exporting = false;
        }
      }
      callback(error, logged);
    });
  };
  Object.defineProperty(prototype, applicationLogCollection, { value: newBridge });
  activeBridge = newBridge;
}
