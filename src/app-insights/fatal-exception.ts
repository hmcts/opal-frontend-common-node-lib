import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as ApiLogs from '@opentelemetry/api-logs';
import type { TelemetryClient } from 'applicationinsights';
import { loadTelemetryModule } from './runtime.js';

type FatalExceptionClient = Pick<TelemetryClient, 'trackException'>;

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
let active: { client: FatalExceptionClient; directory: string } | undefined;

export function enableFatalExceptionTracking(
  connectionString: string,
  client: FatalExceptionClient,
  cloudRoleName?: string | null,
): void {
  if (active?.client === client) return;

  try {
    const userId = process.getuid?.();
    const scope = createHash('sha256')
      .update(JSON.stringify([connectionString, cloudRoleName, process.cwd(), userId]))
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

    active = { client, directory };
    if (!process.listeners('uncaughtExceptionMonitor').includes(persistFatalException)) {
      process.on('uncaughtExceptionMonitor', persistFatalException);
    }
    void replay(directory, client).catch(() => {
      // A replay failure leaves saved exceptions available for the next process.
    });
  } catch {
    // Telemetry setup must tolerate unavailable local storage.
  }
}

function persistFatalException(value: unknown, origin: NodeJS.UncaughtExceptionOrigin): void {
  if (!active) return;
  const { directory } = active;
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

async function replay(directory: string, client: FatalExceptionClient): Promise<void> {
  const files = (await readdir(directory)).filter((file) => recordName.test(file));
  const records = await Promise.all(
    files.map(async (file) => {
      const path = join(directory, file);
      if (Date.now() - Number.parseInt(file, 10) > maxAge) {
        await rm(path, { force: true });
        return undefined;
      }

      try {
        const record = JSON.parse(await readFile(path, 'utf8')) as FatalException;
        return { path, record };
      } catch {
        // Another process may have already replayed and removed the file.
        return undefined;
      }
    }),
  );

  const paths: string[] = [];
  for (const entry of records) {
    if (!entry) continue;
    const { path, record } = entry;
    const exception = new Error(record.message);
    exception.name = record.name;
    exception.stack = record.stack;
    client.trackException({
      exception,
      time: new Date(record.time),
      properties: { fatalExceptionTime: record.time, fatalExceptionOrigin: record.origin },
    });
    paths.push(path);
  }

  if (paths.length > 0) {
    const { logs } = loadTelemetryModule<typeof ApiLogs>('@opentelemetry/api-logs');
    const provider = logs.getLoggerProvider();
    // Flush the exception records directly. The shim's flush() starts with metrics and traces.
    if (!('forceFlush' in provider) || typeof provider.forceFlush !== 'function') return;
    await provider.forceFlush();
    await Promise.all(paths.map((path) => rm(path, { force: true })));
  }
}
