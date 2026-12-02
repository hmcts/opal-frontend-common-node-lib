import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as AzureExporter from '@azure/monitor-opentelemetry-exporter';
import type * as OpenTelemetry from '@opentelemetry/api';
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
  spanContext?: OpenTelemetry.SpanContext;
}

const maxRecords = 32;
const maxAge = 2 * 24 * 60 * 60 * 1000;
const initialRetryDelay = 1_000;
const maxRetryDelay = 60_000;
const maxRetryAfter = 24 * 60 * 60 * 1000;
const requestTimeout = 30_000;
const claimLifetime = 60_000;
const recordName = /^\d+-[0-9a-f-]+\.json$/;
const claimName = /^(\d+-[0-9a-f-]+\.json)\.([1-9]\d*)-(\d+)-(?:lease-(\d+)-)?[0-9a-f-]+\.claim$/;
const processStartedAt = Math.floor(performance.timeOrigin);
let activeDirectory: string | undefined;
let stopActiveTracking: (() => Promise<void>) | undefined;

export function enableFatalExceptionTracking(
  options: ExporterOptions,
  cloudRoleName?: string | null,
): (() => Promise<void>) | undefined {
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

    void stopActiveTracking?.();
    activeDirectory = directory;
    process.on('uncaughtExceptionMonitor', persistFatalException);
    const stopReplay = startReplay(directory, options, cloudRoleName);
    const stop = () => {
      if (stopActiveTracking === stop) {
        stopActiveTracking = undefined;
        activeDirectory = undefined;
        process.off('uncaughtExceptionMonitor', persistFatalException);
      }
      return stopReplay();
    };
    stopActiveTracking = stop;
    return stop;
  } catch {
    // Telemetry setup must tolerate unavailable local storage.
    return undefined;
  }
}

function getCrashSpanContext(): OpenTelemetry.SpanContext | undefined {
  try {
    const { trace, isSpanContextValid } = loadTelemetryModule<typeof OpenTelemetry>('@opentelemetry/api');
    const span = trace.getActiveSpan()?.spanContext();
    if (span && isSpanContextValid(span)) {
      const { traceId, spanId, traceFlags } = span;
      return { traceId, spanId, traceFlags };
    }
  } catch {
    // A context lookup failure must not prevent the crash record from being saved.
  }
  return undefined;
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
      spanContext: getCrashSpanContext(),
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

function startReplay(directory: string, options: ExporterOptions, cloudRoleName?: string | null) {
  const controller = new AbortController();
  let running: Promise<void>;
  let timer: NodeJS.Timeout | undefined;
  let retryDelay = initialRetryDelay;

  function run() {
    running = replay(directory, options, cloudRoleName, controller.signal)
      .catch(() => 0)
      .then((retryAt) => {
        if (retryAt === undefined || controller.signal.aborted) return;
        timer = setTimeout(run, Math.max(retryDelay, retryAt - Date.now())).unref();
        retryDelay = Math.min(retryDelay * 2, maxRetryDelay);
      });
  }

  run();
  return () => {
    controller.abort();
    clearTimeout(timer);
    return running;
  };
}

async function replay(
  directory: string,
  options: ExporterOptions,
  cloudRoleName: string | null | undefined,
  signal: AbortSignal,
): Promise<number | undefined> {
  let exporter: ReturnType<typeof createFatalExceptionExporter> | undefined;
  const send = async (record: FatalException, deadline: number) => {
    if (signal.aborted) return false;
    exporter ??= createFatalExceptionExporter(options, cloudRoleName, signal);
    return exporter.send(record, deadline);
  };
  try {
    const files = await readdir(directory);
    const pending = await files.reduce(
      (previous, file) =>
        previous.then(async (pending) => {
          if (signal.aborted || (exporter?.retryAt ?? 0) > Date.now()) return pending;
          const recordPending = await replayFile(directory, file, send).catch(() => true);
          return pending || recordPending;
        }),
      Promise.resolve(false),
    );
    return pending ? (exporter?.retryAt ?? 0) : undefined;
  } finally {
    await exporter?.shutdown();
  }
}

async function replayFile(
  directory: string,
  file: string,
  send: (record: FatalException, deadline: number) => Promise<boolean>,
): Promise<boolean> {
  const claim = claimName.exec(file);
  const recordFile = claim?.[1] ?? file;
  if (!recordName.test(recordFile)) return false;

  const path = join(directory, file);
  if (claim && (await claimIsActive(claim, path))) return true;
  if (Date.now() - Number.parseInt(recordFile, 10) > maxAge) {
    await rm(path, { force: true });
    return false;
  }

  // A unique destination also lets multiple restarts safely adopt the same abandoned claim.
  const now = Date.now();
  const claimPath = join(
    directory,
    `${recordFile}.${process.pid}-${processStartedAt}-lease-${now + claimLifetime}-${randomUUID()}.claim`,
  );
  await rename(path, claimPath);

  let acknowledged = false;
  try {
    const record = JSON.parse(await readFile(claimPath, 'utf8')) as FatalException;
    acknowledged = await send(record, now + requestTimeout);
  } catch {
    // Preserve the record when reading or exporting fails.
  }

  if (acknowledged) await rm(claimPath, { force: true });
  else await rename(claimPath, join(directory, recordFile));
  return !acknowledged;
}

async function claimIsActive(claim: RegExpExecArray, path: string): Promise<boolean> {
  // Leave enough time for a send to abort before another process can take the record.
  const expiresAt = claim[4] ? Number(claim[4]) : (await lstat(path)).ctimeMs + claimLifetime;
  return expiresAt > Date.now() && claimOwnerIsRunning(Number(claim[2]), Number(claim[3]));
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

function getRetryAt(status: number, header: string | undefined): number {
  if (!header || (status !== 429 && status !== 503)) return 0;
  const now = Date.now();
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return delay > 0 ? now + Math.min(delay, maxRetryAfter) : 0;
}

function createFatalExceptionExporter(
  options: ExporterOptions,
  cloudRoleName: string | null | undefined,
  signal: AbortSignal,
) {
  const { AzureMonitorLogExporter } = loadTelemetryModule<typeof AzureExporter>(
    '@azure/monitor-opentelemetry-exporter',
  );
  const { ExportResultCode, millisToHrTime } = loadTelemetryModule<typeof Core>('@opentelemetry/core');
  const { defaultResource, resourceFromAttributes } = loadTelemetryModule<typeof Resources>('@opentelemetry/resources');
  const resource = cloudRoleName ? resourceFromAttributes({ 'service.name': cloudRoleName }) : defaultResource();

  let acceptedByIngestion = false;
  let retryAt = 0;
  let attemptDeadline: number;
  let attemptSignal: AbortSignal;
  const exporter = new AzureMonitorLogExporter({
    ...options,
    // The library spool owns retries and retains the record until ingestion accepts it.
    disableOfflineStorage: true,
    retryOptions: { maxRetries: 0 },
    additionalPolicies: [
      ...(options.additionalPolicies ?? []),
      {
        position: 'perCall',
        policy: {
          name: 'opalFatalExceptionAcknowledgement',
          async sendRequest(request, next) {
            const remaining = attemptDeadline - Date.now();
            if (remaining <= 0) throw new Error('Fatal exception replay timed out');
            const timeout = request.timeout;
            // The transport's own timeout can outlive a failed request. Use the abort signal for both limits.
            request.timeout = 0;
            request.abortSignal =
              timeout > 0 && timeout < remaining
                ? AbortSignal.any([attemptSignal, AbortSignal.timeout(Math.ceil(timeout))])
                : attemptSignal;
            const response = await next(request).catch((error: { response?: Awaited<ReturnType<typeof next>> }) => {
              if (error?.response)
                retryAt = getRetryAt(error.response.status, error.response.headers.get('retry-after'));
              throw error;
            });
            retryAt = getRetryAt(response.status, response.headers.get('retry-after'));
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
    get retryAt() {
      return retryAt;
    },
    send(record: FatalException, deadline: number): Promise<boolean> {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return Promise.resolve(false);
      attemptDeadline = deadline;
      attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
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
                spanContext: record.spanContext,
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
