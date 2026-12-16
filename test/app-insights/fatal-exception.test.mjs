import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createLocalCertificate, receiveTelemetry } from './local-ingestion.mjs';

const exec = promisify(execFile);
const appInsightsUrl = new URL('../../dist/app-insights/index.js', import.meta.url).href;

function spoolDirectory(directory) {
  const spool = readdirSync(directory).find((file) => file.startsWith('opal-fatal-exceptions-'));
  assert.ok(spool, 'a fatal exception must be persisted before the process exits');
  return join(directory, spool);
}

function pendingExceptions(directory) {
  const path = spoolDirectory(directory);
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
  const equivalentConnection = `LiveEndpoint=${endpoint};ingestionendpoint=${endpoint}/;ApplicationId=local-fixture;instrumentationkey=00000000-0000-0000-0000-000000000000`;
  const spanContext = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', traceFlags: 1 };

  for (const [name, message, statement, injected, legacy, trailingSeparator] of [
    [
      'uncaughtException',
      'synthetic correlated uncaught exception',
      `context.with(trace.setSpanContext(context.active(), ${JSON.stringify(spanContext)}), () => {
        setImmediate(() => { throw error; });
      });`,
      false,
    ],
    ['unhandledRejection', 'synthetic unhandled rejection', 'Promise.reject(error);', false],
    ['unhandledRejection', 'synthetic injected SDK rejection', 'Promise.reject(error);', 'sdk'],
    ['unhandledRejection', 'synthetic injected namespace rejection', 'Promise.reject(error);', 'sdkModule'],
    ['unhandledRejection', 'synthetic rejection in the previous raw spool', 'Promise.reject(error);', undefined, 'raw'],
    [
      'unhandledRejection',
      'synthetic rejection with a trailing separator',
      'Promise.reject(error);',
      undefined,
      undefined,
      true,
    ],
    [
      'unhandledRejection',
      'synthetic rejection in the previous fallback spool',
      'Promise.reject(error);',
      undefined,
      'fallback',
      true,
    ],
  ]) {
    await t.test(message, async () => {
      const crashDirectory = mkdtempSync(join(directory, 'case-'));
      const initialConnection = trailingSeparator ? `${connectionString};` : connectionString;
      const reorderedConnection = trailingSeparator ? `${equivalentConnection};` : equivalentConnection;
      const start = (connection) => `
        import { AppInsights } from ${JSON.stringify(appInsightsUrl)};
        new AppInsights(${injected || ''}).enable(true, ${JSON.stringify(connection)}, 'opal-fatal-test');
      `;
      const env = {
        ...process.env,
        TMPDIR: crashDirectory,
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
      const crash = run(`
        import sdk from 'applicationinsights';
        import * as sdkModule from 'applicationinsights';
        import { context, trace } from '@opentelemetry/api';
        ${start(initialConnection)}
        const error = new TypeError(${JSON.stringify(message)});
        ${statement}
      `);
      await assert.rejects(crash, (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, new RegExp(`TypeError: ${message}`));
        return true;
      });
      const crashWindowEnd = Date.now();
      assert.equal(pendingExceptions(crashDirectory).length, 1);

      let legacyDirectory;
      if (legacy) {
        const destination = legacy === 'fallback' ? [initialConnection, null, null, null] : initialConnection;
        const scope = createHash('sha256')
          .update(JSON.stringify([destination, 'opal-fatal-test', process.cwd(), process.getuid?.()]))
          .digest('hex');
        legacyDirectory = join(crashDirectory, `opal-fatal-exceptions-${scope}`);
        if (spoolDirectory(crashDirectory) !== legacyDirectory) {
          renameSync(spoolDirectory(crashDirectory), legacyDirectory);
        }
      }

      const restart = run(`
        import sdk from 'applicationinsights';
        import * as sdkModule from 'applicationinsights';
        sdk.TelemetryClient.prototype.flush = async () => process.stdout.write('unexpected multi-signal flush');
        ${start(legacy ? initialConnection : reorderedConnection)}
        ${
          legacy
            ? 'await new Promise((resolve) => setTimeout(resolve, 600));'
            : `
          process.stdin.resume();
          await new Promise((resolve) => process.stdin.once('end', resolve));
        `
        }
        await sdk.defaultClient.shutdown();
      `);
      const findException = () =>
        envelopes.find(
          (item) => item.data.baseType === 'ExceptionData' && item.data.baseData.exceptions[0].message === message,
        );
      if (legacyDirectory) {
        await restart;
        assert.equal(findException(), undefined);
        assert.equal(readdirSync(legacyDirectory).length, 1);
        return;
      }
      try {
        const deadline = Date.now() + 5_000;
        while (!findException() && Date.now() < deadline) await delay(25);
        const envelope = findException();
        assert.ok(envelope, 'equivalent settings must replay the crash');
        assert.equal(envelope.data.baseData.exceptions[0].typeName, 'TypeError');
        assert.equal(envelope.tags['ai.cloud.role'], 'opal-fatal-test');
        assert.equal(envelope.data.baseData.properties.fatalExceptionOrigin, name);
        assert.equal(envelope.tags['ai.operation.id'], name === 'uncaughtException' ? spanContext.traceId : undefined);
        assert.equal(
          envelope.tags['ai.operation.parentId'],
          name === 'uncaughtException' ? spanContext.spanId : undefined,
        );
        const time = Date.parse(envelope.data.baseData.properties.fatalExceptionTime);
        assert.ok(time >= crashWindowStart && time <= crashWindowEnd);
        // The exporter's nanosecond conversion can round down by one millisecond.
        assert.ok(Math.abs(Date.parse(envelope.time) - time) <= 1);
      } finally {
        restart.child.stdin.end();
        const { stdout } = await restart;
        assert.doesNotMatch(stdout, /unexpected multi-signal flush/);
      }
    });
  }
  assert.equal(envelopes.filter((item) => item.data.baseType === 'ExceptionData').length, 5);
});

async function replayFixture(t, respond) {
  const directory = mkdtempSync(join(tmpdir(), 'opal-fatal-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = createLocalCertificate(directory);
  const attempts = [];
  const server = createServer(certificate, async (req, res) => {
    const batch = [];
    let body;
    await receiveTelemetry(batch)(req, {
      setHeader: res.setHeader.bind(res),
      end: (payload) => (body = payload),
    });
    const exceptions = batch.filter((item) => item.data.baseType === 'ExceptionData');
    if (exceptions.length) {
      attempts.push(...exceptions);
      await respond(res, body, exceptions);
    } else {
      res.end(body);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const endpoint = `https://127.0.0.1:${server.address().port}`;
  const connectionString = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;
  const start = (role) => `
    import { AppInsights } from ${JSON.stringify(appInsightsUrl)};
    new AppInsights().enable(true, ${JSON.stringify(connectionString)}, ${JSON.stringify(role)});
  `;
  const run = (source, clockAdvanceMs = 0, role = 'opal-fatal-test') =>
    exec(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      const now = Date.now;
      if (${clockAdvanceMs}) Date.now = () => now() + ${clockAdvanceMs};
      ${start(role)}
      ${source}
    `,
      ],
      {
        env: {
          ...process.env,
          TMPDIR: directory,
          NODE_EXTRA_CA_CERTS: certificate.certPath,
          APPLICATION_INSIGHTS_NO_STATSBEAT: 'true',
          APPLICATIONINSIGHTS_SDKSTATS_DISABLED: 'true',
          WEBSITE_SITE_NAME: 'local-ingestion-test',
        },
        timeout: 15_000,
      },
    );
  return {
    attempts,
    pending: () => pendingExceptions(directory),
    pendingAcrossSpools: () =>
      readdirSync(directory)
        .filter((entry) => entry.startsWith('opal-fatal-exceptions-'))
        .flatMap((entry) => readdirSync(join(directory, entry))),
    crash: (message, role) => assert.rejects(run(`throw new Error(${JSON.stringify(message)});`, 0, role), { code: 1 }),
    claim(pid, legacy) {
      const [record] = pendingExceptions(directory);
      const spool = spoolDirectory(directory);
      const startedAt = Date.now() - 60_000;
      const lease = legacy ? '' : `-lease-${Date.now() + 60_000}`;
      renameSync(join(spool, record), join(spool, `${record}.${pid}-${startedAt}${lease}-1234abcd.claim`));
    },
    restart({ clockAdvanceMs = 0, holdAfterShutdownMs = 0, shutdownMonitor = false, role } = {}) {
      const shutdown = shutdownMonitor ? 'sdk.shutdownAzureMonitor()' : 'sdk.defaultClient.shutdown()';
      const result = run(
        `
        import sdk from 'applicationinsights';
        process.stdin.resume();
        await new Promise((resolve) => process.stdin.once('end', resolve));
          await ${shutdown};
          if (${holdAfterShutdownMs}) await new Promise((resolve) => setTimeout(resolve, ${holdAfterShutdownMs}));
      `,
        clockAdvanceMs,
        role,
      );
      // Each test asserts the outcome or terminates the process explicitly.
      void result.catch(() => {});
      t.after(() => result.child.kill());
      return result;
    },
  };
}

async function waitFor(condition, message) {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) await delay(25);
  assert.ok(condition(), message);
}

test('shares ingestion Retry-After across role spools in different workers', async (t) => {
  let rejectedAt;
  let acceptedAt;
  const fixture = await replayFixture(t, (res, body) => {
    if (fixture.attempts.length === 1) {
      rejectedAt = Date.now();
      res.writeHead(429, { 'Retry-After': '4' }).end('{"message":"Throttled"}');
    } else {
      acceptedAt = Date.now();
      res.end(body);
    }
  });
  const secondRole = 'opal-second-role';
  await fixture.crash('synthetic fatal exception for the first role');
  await fixture.crash('synthetic fatal exception for the second role', secondRole);
  assert.equal(fixture.pendingAcrossSpools().length, 2);

  const firstWorker = fixture.restart();
  await waitFor(
    () => fixture.pendingAcrossSpools().some((file) => file.includes('.retry-')),
    'publish first worker’s deadline',
  );
  firstWorker.child.stdin.end();
  await firstWorker;

  const secondWorker = fixture.restart({ role: secondRole });
  await waitFor(() => fixture.attempts.length === 2, 'replay the second record after the shared deadline');
  await waitFor(() => fixture.pendingAcrossSpools().length === 1, 'remove the acknowledged second record');
  secondWorker.child.stdin.end();
  await secondWorker;
  assert.ok(acceptedAt - rejectedAt >= 4_000, 'a different record must wait for ingestion Retry-After');
  assert.equal(
    fixture.attempts[1].data.baseData.exceptions[0].message,
    'synthetic fatal exception for the second role',
  );
});

test('retains a replay until ingestion confirms that it accepted the exception', async (t) => {
  let rejectedResponse;
  const fixture = await replayFixture(t, (res, body) => {
    if (rejectedResponse) res.writeHead(rejectedResponse.status).end(rejectedResponse.body);
    else res.end(body);
  });
  await fixture.crash('synthetic fatal exception');
  const saved = fixture.pending();
  assert.equal(saved.length, 1);

  await t.test('retains on HTTP 403', async () => {
    rejectedResponse = { status: 403, body: '{"message":"Forbidden"}' };
    const rejected = fixture.restart();
    await waitFor(() => fixture.attempts.length === 1, 'first restart must attempt replay');
    await waitFor(() => fixture.pending()[0] === saved[0], 'rejected replay must return to the spool');
    rejected.child.stdin.end();
    await rejected;
    assert.deepEqual(fixture.pending(), saved);
  });

  await t.test('retains when HTTP 200 did not accept the item', async () => {
    rejectedResponse = { status: 200, body: '{"itemsReceived":1,"itemsAccepted":0,"errors":[]}' };
    const rejected = fixture.restart();
    await waitFor(() => fixture.attempts.length === 2, 'second restart must attempt replay');
    await waitFor(() => fixture.pending()[0] === saved[0], 'unacknowledged replay must return to the spool');
    rejected.child.stdin.end();
    await rejected;
    assert.deepEqual(fixture.pending(), saved);
  });

  rejectedResponse = undefined;
  const accepted = fixture.restart();
  await waitFor(() => fixture.pending().length === 0, 'acknowledged replay must leave the spool');
  accepted.child.stdin.end();
  await accepted;
  assert.deepEqual(
    fixture.attempts.map((item) => item.data.baseData.exceptions[0].message),
    ['synthetic fatal exception', 'synthetic fatal exception', 'synthetic fatal exception'],
  );
});

test('replays an abandoned claim after overlapping restarts', async (t) => {
  let finishFirst;
  const firstResponse = new Promise((resolve) => (finishFirst = resolve));
  t.after(finishFirst);
  const fixture = await replayFixture(t, async (res, body) => {
    if (fixture.attempts.length === 1) await firstResponse;
    res.end(body);
  });
  await fixture.crash('synthetic fatal exception');
  assert.equal(fixture.pending().length, 1);

  const owner = fixture.restart();
  await waitFor(() => fixture.attempts.length === 1, 'first restart must attempt replay');
  const overlapping = fixture.restart();
  // Allow the second process to start and its asynchronous replay to run while the first request is held.
  await delay(1_000);
  overlapping.child.stdin.end();
  await overlapping;
  assert.equal(fixture.attempts.length, 1);

  owner.child.kill('SIGKILL');
  await assert.rejects(owner, { signal: 'SIGKILL' });
  finishFirst();
  const recovered = fixture.restart();
  await waitFor(() => fixture.pending().length === 0, 'a later process must replay the abandoned claim');
  recovered.child.stdin.end();
  await recovered;
  assert.equal(fixture.attempts.length, 2);
});

test('retries a rejected replay when ingestion recovers in the same process', async (t) => {
  let healthy = false;
  let rejectedAt;
  let acceptedAt;
  const fixture = await replayFixture(t, (res, body) => {
    if (!healthy) {
      rejectedAt = Date.now();
      res.writeHead(503, { 'Retry-After': '2' }).end('{"message":"Unavailable"}');
    } else {
      acceptedAt = Date.now();
      res.end(body);
    }
  });
  await fixture.crash('synthetic fatal exception');
  const [saved] = fixture.pending();
  assert.ok(saved);

  const running = fixture.restart();
  await waitFor(
    () => fixture.attempts.length && fixture.pending()[0]?.endsWith('.json'),
    '503 must return the record to the spool',
  );
  healthy = true;
  await waitFor(() => fixture.pending().length === 0, 'ingestion recovered without a process restart');
  running.child.stdin.end();
  await running;
  assert.ok(acceptedAt - rejectedAt >= 2_000, 'must respect ingestion Retry-After before replaying');
  assert.equal(fixture.attempts.at(-1).data.baseData.exceptions[0].message, 'synthetic fatal exception');
});

test('shares the ingestion retry deadline with a subsequent worker', async (t) => {
  let rejectedAt;
  let acceptedAt;
  const fixture = await replayFixture(t, (res, body) => {
    if (rejectedAt === undefined) {
      rejectedAt = Date.now();
      res.writeHead(429, { 'Retry-After': '4' }).end('{"message":"Throttled"}');
    } else {
      acceptedAt = Date.now();
      res.end(body);
    }
  });
  await fixture.crash('synthetic fatal exception');

  const first = fixture.restart();
  await waitFor(
    () => fixture.attempts.length === 1 && fixture.pending()[0]?.endsWith('.json'),
    'the throttled exception must return to the spool',
  );
  first.child.stdin.end();
  await first;
  assert.ok(Date.now() - rejectedAt < 4_000, 'the first worker must exit before the retry deadline');

  const second = fixture.restart();
  await waitFor(() => fixture.pending().length === 0, 'the second worker must deliver the exception');
  second.child.stdin.end();
  await second;

  assert.equal(fixture.attempts.length, 2);
  assert.ok(acceptedAt - rejectedAt >= 4_000, 'another worker must respect the original Retry-After');
});

test('recovers expired claims whose PID belongs to a different live process', async (t) => {
  for (const legacy of [true, false]) {
    await t.test(legacy ? 'legacy claim' : 'claim with a lease', async (t) => {
      const fixture = await replayFixture(t, (res, body) => res.end(body));
      await fixture.crash('synthetic fatal exception');
      // The test process is live throughout the replay, like a new owner of a recycled PID.
      fixture.claim(process.pid, legacy);

      const running = fixture.restart({ clockAdvanceMs: 61_000 });
      await waitFor(() => fixture.pending().length === 0, 'live PID must not block an expired claim');
      running.child.stdin.end();
      await running;
      assert.equal(fixture.attempts.length, 1);
    });
  }
});

test('direct SDK shutdown releases an in-flight replay claim', async (t) => {
  let finishResponse;
  const responseReady = new Promise((resolve) => (finishResponse = resolve));
  t.after(finishResponse);
  const fixture = await replayFixture(t, async (res, body) => {
    await responseReady;
    res.end(body);
  });
  await fixture.crash('synthetic fatal exception');
  const [saved] = fixture.pending();

  const running = fixture.restart({ shutdownMonitor: true });
  await waitFor(() => fixture.attempts.length === 1, 'startup must send the saved exception');
  assert.match(fixture.pending()[0], /\.claim$/);
  running.child.stdin.end();
  await running;
  assert.deepEqual(fixture.pending(), [saved]);
});

test('client shutdown cancels the next scheduled retry', async (t) => {
  const fixture = await replayFixture(t, (res) => res.writeHead(403).end('{"message":"Forbidden"}'));
  await fixture.crash('synthetic fatal exception');
  const [saved] = fixture.pending();

  const running = fixture.restart({ holdAfterShutdownMs: 1_500 });
  await waitFor(
    () => fixture.attempts.length && fixture.pending()[0] === saved,
    '403 must return the record to the spool',
  );
  running.child.stdin.end();
  await running;
  assert.equal(fixture.attempts.length, 1);
  assert.deepEqual(fixture.pending(), [saved]);
});
