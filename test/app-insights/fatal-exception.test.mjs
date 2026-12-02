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
  const start = `
    import { AppInsights } from ${JSON.stringify(appInsightsUrl)};
    new AppInsights().enable(true, ${JSON.stringify(connectionString)}, 'opal-fatal-test');
  `;
  const run = (source) =>
    exec(process.execPath, ['--input-type=module', '-e', `${start}\n${source}`], {
      env: {
        ...process.env,
        TMPDIR: directory,
        NODE_EXTRA_CA_CERTS: certificate.certPath,
        APPLICATION_INSIGHTS_NO_STATSBEAT: 'true',
        APPLICATIONINSIGHTS_SDKSTATS_DISABLED: 'true',
        WEBSITE_SITE_NAME: 'local-ingestion-test',
      },
      timeout: 15_000,
    });
  return {
    attempts,
    pending: () => pendingExceptions(directory),
    crash: (message) => assert.rejects(run(`throw new Error(${JSON.stringify(message)});`), { code: 1 }),
    restart() {
      const result = run(`
        import sdk from 'applicationinsights';
        process.stdin.resume();
        await new Promise((resolve) => process.stdin.once('end', resolve));
        await sdk.defaultClient.shutdown();
      `);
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
