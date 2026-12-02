import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as AzureExporter from '@azure/monitor-opentelemetry-exporter';
import type * as Core from '@opentelemetry/core';
import type * as Resources from '@opentelemetry/resources';
import { loadTelemetryModule } from './runtime.js';

type ExporterOptions = AzureExporter.AzureMonitorExporterOptions;

interface FatalException {
  name: string;
  message: string;
  stack?: string;
  time: string;
  origin: NodeJS.UncaughtExceptionOrigin;
}

const maxRecords = 32;
const maxAge = 2 * 24 * 60 * 60 * 1000;
const recordName = /^\d+-[0-9a-f-]+\.json$/;
const claimName = /^(\d+-[0-9a-f-]+\.json)\.([1-9]\d*)-(\d+)-[0-9a-f-]+\.claim$/;
const processStartedAt = Math.floor(performance.timeOrigin);
let activeDirectory: string | undefined;

export function enableFatalExceptionTracking(options: ExporterOptions, cloudRoleName?: string | null): void {
  if (!options.connectionString) return;

  try {
    const userId = process.getuid?.();
    const scope = createHash('sha256')
      .update(JSON.stringify([options.connectionString, cloudRoleName, process.cwd(), userId]))
      .digest('hex');
    const directory = join(tmpdir(), `opal-fatal-exceptions-${scope}`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const permissions = lstatSync(directory);
    if (
      !permissions.isDirectory() ||
      (userId !== undefined && (permissions.uid !== userId || permissions.mode & 0o077))
    ) {
      return;
    }

    activeDirectory = directory;
    if (!process.listeners('uncaughtExceptionMonitor').includes(persistFatalException)) {
      process.on('uncaughtExceptionMonitor', persistFatalException);
    }
    void replay(directory, options, cloudRoleName).catch(() => {
      // A replay failure leaves saved exceptions available for the next process.
    });
  } catch {
    // Telemetry setup must tolerate unavailable local storage.
  }
}

function persistFatalException(value: unknown, origin: NodeJS.UncaughtExceptionOrigin): void {
  if (!activeDirectory) return;
  const directory = activeDirectory;
  try {
    const now = new Date();
    const error = value instanceof Error ? value : new Error('A non-Error value was thrown');
    const record: FatalException = {
      name: error.name.slice(0, 1_024),
      message: error.message.slice(0, 32_768),
      stack: error.stack?.slice(0, 32_768),
      time: now.toISOString(),
      origin,
    };
    const path = join(directory, `${now.getTime()}-${randomUUID()}.json`);
    const stagingPath = `${path}.tmp`;

    // Node may exit as soon as the monitor returns. Publish a complete file synchronously.
    writeFileSync(stagingPath, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(stagingPath, path);
    const files = readdirSync(directory)
      .filter((file) => recordName.test(file))
      .sort((left, right) => left.localeCompare(right));
    for (const file of files.slice(0, Math.max(0, files.length - maxRecords))) {
      rmSync(join(directory, file), { force: true });
    }
  } catch {
    // A telemetry failure must leave Node's fatal error handling intact.
  }
}

async function replay(directory: string, options: ExporterOptions, cloudRoleName?: string | null): Promise<void> {
  let exporter: ReturnType<typeof createFatalExceptionExporter> | undefined;
  const send = (record: FatalException) => {
    exporter ??= createFatalExceptionExporter(options, cloudRoleName);
    return exporter.send(record);
  };
  try {
    const files = await readdir(directory);
    await files.reduce((previous, file) => previous.then(() => replayFile(directory, file, send)), Promise.resolve());
  } finally {
    await exporter?.shutdown();
  }
}

async function replayFile(
  directory: string,
  file: string,
  send: (record: FatalException) => Promise<boolean>,
): Promise<void> {
  const claim = claimName.exec(file);
  const recordFile = claim?.[1] ?? file;
  if (!recordName.test(recordFile) || (claim && claimOwnerIsRunning(Number(claim[2]), Number(claim[3])))) return;

  const path = join(directory, file);
  if (Date.now() - Number.parseInt(recordFile, 10) > maxAge) {
    await rm(path, { force: true });
    return;
  }

  // A unique destination also lets multiple restarts safely adopt the same abandoned claim.
  const claimPath = join(directory, `${recordFile}.${process.pid}-${processStartedAt}-${randomUUID()}.claim`);
  try {
    await rename(path, claimPath);
  } catch {
    // Another process may have acquired the record first.
    return;
  }

  let acknowledged = false;
  try {
    const record = JSON.parse(await readFile(claimPath, 'utf8')) as FatalException;
    acknowledged = await send(record);
  } catch {
    // Preserve the record when reading or exporting fails.
  }

  if (acknowledged) await rm(claimPath, { force: true });
  else await rename(claimPath, join(directory, recordFile));
}

function claimOwnerIsRunning(pid: number, startedAt: number): boolean {
  // A container restart can reuse the current PID.
  if (pid === process.pid) return startedAt === processStartedAt;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

function createFatalExceptionExporter(options: ExporterOptions, cloudRoleName?: string | null) {
  const { AzureMonitorLogExporter } = loadTelemetryModule<typeof AzureExporter>(
    '@azure/monitor-opentelemetry-exporter',
  );
  const { ExportResultCode, millisToHrTime } = loadTelemetryModule<typeof Core>('@opentelemetry/core');
  const { defaultResource, resourceFromAttributes } = loadTelemetryModule<typeof Resources>('@opentelemetry/resources');
  const resource = cloudRoleName ? resourceFromAttributes({ 'service.name': cloudRoleName }) : defaultResource();

  let acceptedByIngestion = false;
  const exporter = new AzureMonitorLogExporter({
    ...options,
    // Keep a single retry copy in the library spool until ingestion accepts it.
    disableOfflineStorage: true,
    additionalPolicies: [
      ...(options.additionalPolicies ?? []),
      {
        position: 'perCall',
        policy: {
          name: 'opalFatalExceptionAcknowledgement',
          async sendRequest(request, next) {
            request.timeout ||= 30_000;
            const response = await next(request);
            // The exporter can report success for data it drops, including an invalid instrumentation key.
            if (response.status === 200 && response.bodyAsText) {
              try {
                const body = JSON.parse(response.bodyAsText);
                acceptedByIngestion = body?.itemsReceived === 1 && body.itemsAccepted === 1;
              } catch {
                // An unreadable response cannot confirm acceptance.
              }
            }
            return response;
          },
        },
      },
    ],
  });

  return {
    send(record: FatalException): Promise<boolean> {
      // Send one exception per request so an acknowledgment applies to exactly one spool record.
      acceptedByIngestion = false;
      return new Promise((resolve, reject) => {
        void exporter
          .export(
            [
              {
                hrTime: millisToHrTime(Date.parse(record.time)),
                hrTimeObserved: millisToHrTime(Date.now()),
                resource,
                instrumentationScope: { name: 'opal-fatal-exceptions' },
                attributes: {
                  '_MS.baseType': 'ExceptionData',
                  fatalExceptionTime: record.time,
                  fatalExceptionOrigin: record.origin,
                },
                body: {
                  severityLevel: 'Error',
                  exceptions: [
                    {
                      typeName: record.name,
                      message: record.message,
                      stack: record.stack,
                      hasFullStack: Boolean(record.stack),
                    },
                  ],
                },
                droppedAttributesCount: 0,
              },
            ],
            (result) => resolve(result.code === ExportResultCode.SUCCESS && acceptedByIngestion),
          )
          .catch(reject);
      });
    },
    shutdown: () => exporter.shutdown(),
  };
}
