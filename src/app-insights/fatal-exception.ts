import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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
const defaultIngestionHost = 'https://dc.services.visualstudio.com';
const ingestionPath = '/track';
const recordName = /^(\d+-[0-9a-f-]+)(?:\.retry-(\d+))?\.json$/;
const claimName = /^(.+\.json)\.([1-9]\d*)-(\d+)-(?:lease-(\d+)-)?[0-9a-f-]+\.claim$/;
const processStartedAt = Math.floor(performance.timeOrigin);
type ReplayOutcome = { acknowledged: boolean; retryAt: number };
type DestinationBackoff = { read(): Promise<number>; publish(retryAt: number): Promise<void> };
type Destination = { identity: readonly unknown[]; previousIdentity?: readonly unknown[] };
let activeDirectory: string | undefined;
let stopActiveTracking: (() => Promise<void>) | undefined;

function rawDestination(connectionString: string, { endpoint, host, apiVersion }: ExporterOptions): readonly unknown[] {
  return [connectionString, endpoint, host, apiVersion];
}

function parseConnectionFields(connectionString: string) {
  const fields = new Map<string, string>();
  let valid = true;
  for (const field of connectionString.split(';')) {
    const parts = field.split('=');
    if (parts.length === 2) {
      const [key, value] = parts;
      fields.set(key.toLowerCase(), value);
    } else {
      valid = false;
    }
  }
  return { fields, valid };
}

function getIngestionHost(fields: ReadonlyMap<string, string>, valid: boolean): string {
  // Azure retains explicit settings after a malformed field, but skips suffix expansion and sanitization.
  const location = fields.get('location');
  const suffix = valid ? fields.get('endpointsuffix') : undefined;
  const locationPrefix = location ? `${location}.` : '';
  const defaultHost = suffix ? `https://${locationPrefix}dc.${suffix}` : defaultIngestionHost;
  let ingestionHost = (fields.get('ingestionendpoint') || defaultHost).trim();
  if (valid) {
    if (!ingestionHost.includes('https://')) ingestionHost = ingestionHost.replace('http://', 'https://');
    ingestionHost = ingestionHost.replace(/\/$/, '');
  }
  return ingestionHost || defaultIngestionHost;
}

function getDestination(connectionString: string, options: ExporterOptions): Destination {
  const fallback = rawDestination(connectionString, options);
  const { fields, valid } = parseConnectionFields(connectionString);
  const instrumentationKey = fields.get('instrumentationkey');
  if (!instrumentationKey) return { identity: fallback };

  const host = Object.hasOwn(options, 'host')
    ? (options.host ?? defaultIngestionHost)
    : getIngestionHost(fields, valid);
  try {
    const endpoint = options.endpoint ?? `${host}/${options.apiVersion ?? 'v2.1'}`;
    const url = new URL(`${endpoint}${ingestionPath}`);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      url.hash = '';
      // Match the REST client's slash normalization and keep the spool key format for existing routes.
      const route = url.href.replace(/([^:]\/)\/+/g, '$1');
      const endpointRoute = !url.search && route.endsWith(ingestionPath);
      const normalized = endpointRoute ? new URL(route.slice(0, -ingestionPath.length)).href : route;
      const identity = endpointRoute ? [instrumentationKey, normalized] : [instrumentationKey, route, 'request-url'];
      const previous = new URL(endpoint).href;
      const previousIdentity =
        valid && (!endpointRoute || previous !== normalized) ? [instrumentationKey, previous] : undefined;
      return { identity, previousIdentity };
    }
  } catch {
    // Keep malformed settings isolated instead of guessing an ingestion destination.
  }
  return { identity: fallback };
}

function spoolPath(
  destination: string | readonly unknown[],
  cloudRoleName: string | null | undefined,
  userId?: number,
): string {
  const scope = createHash('sha256')
    .update(JSON.stringify([destination, cloudRoleName, process.cwd(), userId]))
    .digest('hex');
  return join(tmpdir(), `opal-fatal-exceptions-${scope}`);
}

function isPrivateSpool(directory: string, userId?: number): boolean | undefined {
  const permissions = lstatSync(directory, { throwIfNoEntry: false });
  return (
    permissions &&
    permissions.isDirectory() &&
    (userId === undefined || (permissions.uid === userId && !(permissions.mode & 0o077)))
  );
}

function createDestinationBackoff(destination: readonly unknown[], userId?: number): DestinationBackoff {
  const scope = createHash('sha256')
    .update(JSON.stringify([destination, userId]))
    .digest('hex');
  const directory = join(tmpdir(), `opal-fatal-backoff-${scope}`);
  return {
    async read() {
      const privateStorage = isPrivateSpool(directory, userId);
      if (privateStorage === undefined) return 0;
      if (!privateStorage) throw new Error('Fatal exception replay backoff storage is unavailable');

      const now = Date.now();
      const expired: string[] = [];
      let retryAt = 0;
      for (const file of await readdir(directory)) {
        if (!/^\d{1,16}$/.test(file)) continue;
        const deadline = Number(file);
        if (deadline > now) retryAt = Math.max(retryAt, deadline);
        else expired.push(file);
      }
      void Promise.allSettled(expired.map((file) => rm(join(directory, file), { force: true })));
      return retryAt;
    },
    async publish(retryAt) {
      if (!retryAt) return;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!isPrivateSpool(directory, userId)) throw new Error('Fatal exception replay backoff storage is unavailable');

      // A deadline-named marker cannot shorten a later deadline published by another worker.
      try {
        await writeFile(join(directory, String(retryAt)), '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      }
    },
  };
}

export function enableFatalExceptionTracking(
  options: ExporterOptions,
  cloudRoleName?: string | null,
): (() => Promise<void>) | undefined {
  if (!options.connectionString) return;

  try {
    const userId = process.getuid?.();
    const { identity, previousIdentity } = getDestination(options.connectionString, options);
    const directory = spoolPath(identity, cloudRoleName, userId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!isPrivateSpool(directory, userId)) return;

    const directories = [directory];
    if (previousIdentity) {
      const previous = spoolPath(previousIdentity, cloudRoleName, userId);
      if (isPrivateSpool(previous, userId)) directories.push(previous);
    }
    const previousFallback = spoolPath(rawDestination(options.connectionString, options), cloudRoleName, userId);
    if (previousFallback !== directory && isPrivateSpool(previousFallback, userId)) directories.push(previousFallback);
    // Previous versions keyed files by the raw connection string, without endpoint overrides.
    if (options.endpoint === undefined && options.host === undefined && options.apiVersion === undefined) {
      const legacy = spoolPath(options.connectionString, cloudRoleName, userId);
      if (isPrivateSpool(legacy, userId)) directories.push(legacy);
    }

    void stopActiveTracking?.();
    activeDirectory = directory;
    process.on('uncaughtExceptionMonitor', persistFatalException);
    const backoff = createDestinationBackoff(identity, userId);
    const stopReplays = directories.map((spool) => startReplay(spool, options, backoff, cloudRoleName));
    const stop = async () => {
      if (stopActiveTracking === stop) {
        stopActiveTracking = undefined;
        activeDirectory = undefined;
        process.off('uncaughtExceptionMonitor', persistFatalException);
      }
      await Promise.all(stopReplays.map((stopReplay) => stopReplay()));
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

function startReplay(
  directory: string,
  options: ExporterOptions,
  backoff: DestinationBackoff,
  cloudRoleName?: string | null,
) {
  const controller = new AbortController();
  let running: Promise<void>;
  let timer: NodeJS.Timeout | undefined;
  let retryDelay = initialRetryDelay;

  function run() {
    running = replay(directory, options, backoff, cloudRoleName, controller.signal)
      .catch(() => 0)
      .then((retryAt) => {
        if (retryAt === undefined || controller.signal.aborted) return;
        const delay = Math.max(retryDelay, Math.min(retryAt - Date.now(), maxRetryAfter));
        timer = setTimeout(run, delay).unref();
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
  backoff: DestinationBackoff,
  cloudRoleName: string | null | undefined,
  signal: AbortSignal,
): Promise<number | undefined> {
  let exporter: ReturnType<typeof createFatalExceptionExporter> | undefined;
  const send = async (record: FatalException, deadline: number): Promise<ReplayOutcome> => {
    if (signal.aborted) return { acknowledged: false, retryAt: 0 };
    exporter ??= createFatalExceptionExporter(options, backoff, cloudRoleName, signal);
    const acknowledged = await exporter.send(record, deadline).catch(() => false);
    return { acknowledged, retryAt: exporter.retryAt };
  };
  try {
    const files = await readdir(directory);
    if (!files.length || signal.aborted) return undefined;
    const retryAt = await backoff.read();
    if (retryAt > Date.now()) return retryAt;
    const nextRetryAt = await files.reduce(
      (previous, file) =>
        previous.then(async (earliest) => {
          if (signal.aborted || (exporter?.retryAt ?? 0) > Date.now()) return earliest;
          const retryAt = await replayFile(directory, file, send).catch(() => 0);
          return retryAt === undefined ? earliest : Math.min(earliest ?? retryAt, retryAt);
        }),
      Promise.resolve<number | undefined>(undefined),
    );
    return nextRetryAt === undefined ? undefined : Math.max(nextRetryAt, exporter?.retryAt ?? 0);
  } finally {
    await exporter?.shutdown();
  }
}

async function replayFile(
  directory: string,
  file: string,
  send: (record: FatalException, deadline: number) => Promise<ReplayOutcome>,
): Promise<number | undefined> {
  const claim = claimName.exec(file);
  const recordFile = claim?.[1] ?? file;
  const recordMatch = recordName.exec(recordFile);
  if (!recordMatch) return undefined;

  const path = join(directory, file);
  if (claim && (await claimIsActive(claim, path))) return 0;
  if (Date.now() - Number.parseInt(recordFile, 10) > maxAge) {
    await rm(path, { force: true });
    return undefined;
  }

  const now = Date.now();
  const savedRetryAt = Number(recordMatch[2] ?? 0);
  if (savedRetryAt > now) return savedRetryAt;

  // A unique destination also lets multiple restarts safely adopt the same abandoned claim.
  const claimPath = join(
    directory,
    `${recordFile}.${process.pid}-${processStartedAt}-lease-${now + claimLifetime}-${randomUUID()}.claim`,
  );
  await rename(path, claimPath);

  let outcome: ReplayOutcome | undefined;
  try {
    const record = JSON.parse(await readFile(claimPath, 'utf8')) as FatalException;
    outcome = await send(record, now + requestTimeout);
  } catch {
    // Preserve the record when reading or exporting fails.
  }

  if (outcome?.acknowledged) {
    await rm(claimPath, { force: true });
    return undefined;
  }

  const retryAt = outcome?.retryAt ?? 0;
  const retrySuffix = retryAt ? `.retry-${retryAt}` : '';
  // Publishing the deadline and releasing the claim must be one filesystem operation.
  await rename(claimPath, join(directory, `${recordMatch[1]}${retrySuffix}.json`));
  return retryAt;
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
  backoff: DestinationBackoff,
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
  const rememberRetry = (status: number, header: string | undefined) => {
    retryAt = getRetryAt(status, header);
    return backoff.publish(retryAt);
  };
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
            const response = await next(request).catch(
              async (error: { response?: Awaited<ReturnType<typeof next>> }) => {
                if (error?.response)
                  await rememberRetry(error.response.status, error.response.headers.get('retry-after'));
                throw error;
              },
            );
            await rememberRetry(response.status, response.headers.get('retry-after'));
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
      {
        position: 'perRetry',
        policy: {
          name: 'opalFatalExceptionBackoff',
          async sendRequest(request, next) {
            const sharedRetryAt = await backoff.read();
            if (sharedRetryAt > Date.now()) {
              retryAt = sharedRetryAt;
              throw new Error('Fatal exception replay is waiting for ingestion backoff');
            }
            return next(request);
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
      retryAt = 0;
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
