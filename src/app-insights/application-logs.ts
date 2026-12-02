import { Logger } from '@hmcts/nodejs-logging';
import type { TelemetryClient } from 'applicationinsights';

const applicationLogCollection = Symbol.for('hmcts.opal.applicationInsights.winston2');
const severities = new Map([
  ['error', 'Error'],
  ['warn', 'Warning'],
  ['info', 'Information'],
  ['verbose', 'Verbose'],
  ['debug', 'Verbose'],
  ['silly', 'Verbose'],
]);

type ConsoleTransport = {
  [applicationLogCollection]?: true;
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

function safeMessage(logger: string, message: string): string {
  if (logger === 'opalApiProxy' && message.startsWith('client ip: ')) {
    return 'client ip: [redacted]';
  }
  if (logger === 'server' && message.startsWith('Unhandled error processing ')) {
    return 'Unhandled error processing request';
  }
  return message;
}

export function enableApplicationLogCollection(client: Pick<TelemetryClient, 'config' | 'trackTrace'>): void {
  const { enableAutoCollectExternalLoggers, noDiagnosticChannel, noPatchModules } = client.config;
  if (
    enableAutoCollectExternalLoggers === false ||
    noDiagnosticChannel ||
    noPatchModules.split(',').includes('winston')
  ) {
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
  if (!prototype || prototype[applicationLogCollection] || !Object.isExtensible(prototype)) return;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'log');
  if (!descriptor?.writable || typeof descriptor.value !== 'function') return;

  let exporting = false;
  const originalLog = descriptor.value as ConsoleTransport['log'];
  prototype.log = function (level, message, metadata, callback) {
    const severity = severities.get(level);
    const logger = this.label;
    if (exporting || !severity || !logger || this.silent || this.timestamp !== timestamp) {
      return originalLog.call(this, level, message, metadata, callback);
    }

    // Winston 2 invokes the console transport only for logs it has accepted.
    // Mirror successful writes without serializing the original metadata.
    return originalLog.call(this, level, message, metadata, (error, logged) => {
      if (!error && logged && message) {
        exporting = true;
        try {
          client.trackTrace({ message: safeMessage(logger, message), severity, properties: { logger, level } });
        } catch {
          // Application logging must continue if telemetry fails.
        } finally {
          exporting = false;
        }
      }
      callback(error, logged);
    });
  };
  Object.defineProperty(prototype, applicationLogCollection, { value: true });
}
