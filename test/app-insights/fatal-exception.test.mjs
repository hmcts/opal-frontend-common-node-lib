import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createLocalCertificate, receiveTelemetry } from './local-ingestion.mjs';

const exec = promisify(execFile);
const appInsightsUrl = new URL('../../dist/app-insights/index.js', import.meta.url).href;
const fatalExceptionUrl = new URL('../../dist/app-insights/fatal-exception.js', import.meta.url).href;

function pendingExceptions(directory) {
  const spool = readdirSync(directory).find((file) => file.startsWith('opal-fatal-exceptions-'));
  assert.ok(spool, 'a fatal exception must be persisted before the process exits');
  const path = join(directory, spool);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o700);
  const files = readdirSync(path);
  if (process.platform !== 'win32') {
    for (const file of files) assert.equal(statSync(join(path, file)).mode & 0o777, 0o600);
  }
  return files;
}

test('replays fatal exceptions and rejections after a process restarts', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'opal-fatal-exception-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = createLocalCertificate(directory);
  const envelopes = [];
  const server = createServer(certificate, receiveTelemetry(envelopes));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const endpoint = `https://127.0.0.1:${server.address().port}`;
  const connectionString = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;

  for (const [name, message, statement] of [
    ['uncaughtException', 'synthetic uncaught exception', 'setImmediate(() => { throw error; });'],
    ['unhandledRejection', 'synthetic unhandled rejection', 'Promise.reject(error);'],
  ]) {
    await t.test(name, async () => {
      const start = `
        import { AppInsights } from ${JSON.stringify(appInsightsUrl)};
        new AppInsights().enable(true, ${JSON.stringify(connectionString)}, 'opal-fatal-test');
      `;
      const env = {
        ...process.env,
        TMPDIR: directory,
        NODE_EXTRA_CA_CERTS: certificate.certPath,
        APPLICATION_INSIGHTS_NO_STATSBEAT: 'true',
        APPLICATIONINSIGHTS_SDKSTATS_DISABLED: 'true',
        WEBSITE_SITE_NAME: 'local-ingestion-test',
      };
      const run = (source) =>
        exec(process.execPath, ['--unhandled-rejections=throw', '--input-type=module', '-e', source], {
          env,
          timeout: 15_000,
        });

      const crashWindowStart = Date.now();
      const crash = run(`${start}\nconst error = new TypeError(${JSON.stringify(message)});\n${statement}`);
      await assert.rejects(crash, (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, new RegExp(`TypeError: ${message}`));
        return true;
      });
      const crashWindowEnd = Date.now();
      assert.equal(pendingExceptions(directory).length, 1);

      const restart = run(`
        import sdk from 'applicationinsights';
        sdk.TelemetryClient.prototype.flush = async () => process.stdout.write('unexpected multi-signal flush');
        ${start}
        process.stdin.resume();
        await new Promise((resolve) => process.stdin.once('end', resolve));
        await sdk.defaultClient.shutdown();
      `);
      const findException = () =>
        envelopes.find(
          (item) => item.data.baseType === 'ExceptionData' && item.data.baseData.exceptions[0].message === message,
        );
      try {
        const deadline = Date.now() + 5_000;
        while (!findException() && Date.now() < deadline) await delay(25);
        const envelope = findException();
        assert.ok(envelope, 'the fatal error must reach ingestion after restart');
        assert.equal(envelope.data.baseData.exceptions[0].typeName, 'TypeError');
        assert.equal(envelope.tags['ai.cloud.role'], 'opal-fatal-test');
        assert.equal(envelope.data.baseData.properties.fatalExceptionOrigin, name);
        const time = Date.parse(envelope.data.baseData.properties.fatalExceptionTime);
        assert.ok(time >= crashWindowStart && time <= crashWindowEnd);
      } finally {
        restart.child.stdin.end();
        const { stdout } = await restart;
        assert.equal(stdout, '');
      }
    });
  }
  assert.equal(envelopes.filter((item) => item.data.baseType === 'ExceptionData').length, 2);
});

test('retains fatal exceptions when replay flush rejects', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'opal-fatal-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (source) =>
    exec(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, TMPDIR: directory },
      timeout: 5_000,
    });
  const start = `import { enableFatalExceptionTracking } from ${JSON.stringify(fatalExceptionUrl)};`;
  await assert.rejects(
    run(`${start}
      enableFatalExceptionTracking('synthetic-connection', { trackException() {} });
      throw new Error('synthetic fatal exception');
    `),
    { code: 1 },
  );
  const saved = pendingExceptions(directory);
  assert.equal(saved.length, 1);

  const { stdout } = await run(`${start}
    import { logs } from '@opentelemetry/api-logs';
    await new Promise((resolve) => {
      logs.setGlobalLoggerProvider({
        getLogger() {},
        async forceFlush() {
          resolve();
          throw new Error('synthetic flush failure');
        },
      });
      enableFatalExceptionTracking('synthetic-connection', {
        trackException({ exception }) { process.stdout.write(exception.message); },
      });
    });
  `);
  assert.equal(stdout, 'synthetic fatal exception');
  assert.deepEqual(pendingExceptions(directory), saved);
});
