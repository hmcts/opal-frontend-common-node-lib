import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createLocalCertificate, receiveTelemetry } from './local-ingestion.mjs';

const exec = promisify(execFile);
const appInsightsUrl = new URL('../../dist/app-insights/index.js', import.meta.url).href;
const inlineConfiguration = 'APPLICATIONINSIGHTS_CONFIGURATION_CONTENT';
const fileConfiguration = 'APPLICATIONINSIGHTS_CONFIGURATION_FILE';

async function localTelemetry(t, sharedCertificate) {
  const directory = mkdtempSync(join(tmpdir(), 'opal-sdk-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = sharedCertificate ?? createLocalCertificate(directory);
  const envelopes = [];
  const traces = [];
  const batches = [];
  const server = createServer(certificate, async (req, res) => {
    if (req.url === '/v1/traces') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      traces.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
      return;
    }
    const items = [];
    await receiveTelemetry(items)(req, res);
    envelopes.push(...items);
    batches.push({ path: req.url, items });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const endpoint = `https://127.0.0.1:${server.address().port}`;
  const connection = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;
  return {
    directory,
    certificate,
    endpoint,
    connection,
    envelopes,
    traces,
    batches,
    run(script, options = {}, { sdk = 'sdk', warm = false, beforeEnable = '' } = {}) {
      const source = `
        import assert from 'node:assert/strict';
        import { once } from 'node:events';
        import http from 'node:http';
        import sdk from 'applicationinsights';
        import { AppInsights } from ${JSON.stringify(appInsightsUrl)};
        const nativeRequest = http.request;
        const previousJson = process.env.${inlineConfiguration};
        if (${warm}) {
          sdk.setup(${JSON.stringify(connection)}).start();
          const previousClient = sdk.defaultClient;
          sdk.dispose();
          await previousClient.shutdown();
        }
        ${beforeEnable}
        const enabledConfig = new AppInsights(${sdk}).enable(true, ${JSON.stringify(connection)}, 'opal-sdk-config-test');
        assert.equal(process.env.${inlineConfiguration}, previousJson);
        ${script}
      `;
      return exec(process.execPath, ['--unhandled-rejections=throw', '--input-type=module', '-e', source], {
        env: {
          ...process.env,
          TMPDIR: directory,
          NODE_EXTRA_CA_CERTS: certificate.certPath,
          APPLICATION_INSIGHTS_NO_STATSBEAT: 'true',
          APPLICATIONINSIGHTS_SDKSTATS_DISABLED: 'true',
          WEBSITE_SITE_NAME: 'local-ingestion-test',
          OTEL_SDK_DISABLED: '',
          APPLICATION_INSIGHTS_NO_PATCH_MODULES: '',
          [inlineConfiguration]: '',
          [fileConfiguration]: '',
          ...options,
        },
        timeout: 15_000,
      });
    },
  };
}

test('retains the safe HTTP hooks and other JSON settings with an injected SDK', async (t) => {
  const fixture = await localTelemetry(t);
  const configuration = JSON.stringify({
    instrumentationOptions: { http: { enabled: true } },
    otlpTraceExporterConfig: { enabled: true, url: `${fixture.endpoint}/v1/traces` },
  });
  const path = join(fixture.directory, 'applicationinsights.json');
  writeFileSync(path, configuration);

  for (const [source, options, warm] of [
    ['inline JSON', { [inlineConfiguration]: configuration }, false],
    ['JSON file', { [fileConfiguration]: path }, false],
    ['cached inline JSON from a disposed SDK', { [inlineConfiguration]: configuration }, true],
  ]) {
    await t.test(source, async () => {
      fixture.traces.length = 0;
      await fixture.run(
        `
          const path = '/fixture?color=lavender';
          const server = http.createServer((req, res) => {
            assert.equal(req.url, path);
            res.end('ok');
          });
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          const request = nativeRequest({ hostname: '127.0.0.1', port: server.address().port, path });
          const responsePromise = once(request, 'response');
          request.end();
          const [response] = await responsePromise;
          response.resume();
          await once(response, 'end');
          await sdk.defaultClient.flush();
          await new Promise((resolve) => server.close(resolve));
          await sdk.defaultClient.shutdown();
        `,
        options,
        { warm },
      );
      const spans = fixture.traces.flatMap((trace) =>
        trace.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
      );
      const span = spans.find((candidate) =>
        candidate.attributes.some(({ key, value }) => key === 'url.path' && value.stringValue === '/fixture'),
      );
      assert.ok(span, 'the JSON-configured OTLP exporter must receive the inbound span');
      assert.equal(
        span.attributes.some(({ key }) => key === 'url.query'),
        false,
      );
    });
  }
});

test('preserves fatal rejection behavior with injected JSON exception collection enabled', async (t) => {
  const fixture = await localTelemetry(t);
  const options = { [inlineConfiguration]: JSON.stringify({ enableAutoCollectExceptions: true }) };
  for (const [label, warm] of [
    ['new SDK', false],
    ['cached JSON from a disposed SDK', true],
  ]) {
    await t.test(label, () =>
      assert.rejects(
        fixture.run("Promise.reject(new Error('synthetic SDK configuration rejection'));", options, { warm }),
        { code: 1 },
      ),
    );
  }
});

test('reports an already-running injected SDK without taking over caller telemetry', async (t) => {
  const fixture = await localTelemetry(t);
  const options = { [inlineConfiguration]: JSON.stringify({ enableAutoCollectExceptions: true }) };
  const { stderr } = await fixture.run(
    `
      assert.equal(enabledConfig.enabled, false);
      assert.equal(sdk.defaultClient, client);
      assert.equal(client.config.enableAutoCollectExceptions, true);
      assert.equal(client.config.azureMonitorOpenTelemetryOptions, azureOptions);
      assert.deepEqual(process.listeners('unhandledRejection'), rejectionHandlers);
      assert.deepEqual(process.listeners('uncaughtExceptionMonitor'), crashMonitors);
      assert.equal(http.request, callerRequest);
      client.trackTrace({ message: 'caller telemetry after the declined enable' });
      await client.flush();
      await client.shutdown();
    `,
    options,
    {
      beforeEnable: `
        sdk.setup(${JSON.stringify(fixture.connection)}).start();
        const client = sdk.defaultClient;
        const azureOptions = client.config.azureMonitorOpenTelemetryOptions;
        const rejectionHandlers = process.listeners('unhandledRejection');
        const crashMonitors = process.listeners('uncaughtExceptionMonitor');
        const callerRequest = http.request;
      `,
    },
  );
  assert.match(stderr, /Application Insights v3 is already initialized/);
  assert.ok(
    fixture.envelopes.some((item) => item.data?.baseData?.message === 'caller telemetry after the declined enable'),
  );
  assert.ok(!fixture.envelopes.some((item) => item.data?.baseData?.message === 'App insights activated'));
});

test('reports unsupported v3 SDK adapters without starting telemetry', async (t) => {
  const fixture = await localTelemetry(t);
  for (const [label, facade] of [
    ['delegated client', false],
    ['legacy-shaped client facade', true],
  ]) {
    await t.test(label, async () => {
      const { stderr } = await fixture.run(
        `
          assert.equal(enabledConfig.enabled, false);
          assert.equal(setupCalls, 0);
          assert.equal(clientReads, 0);
          assert.equal(sdk.defaultClient, initialClient);
          assert.deepEqual(process.listeners('uncaughtExceptionMonitor'), crashMonitors);
        `,
        {},
        {
          sdk: 'adapter',
          beforeEnable: `
            const crashMonitors = process.listeners('uncaughtExceptionMonitor');
            const initialClient = sdk.defaultClient;
            let setupCalls = 0;
            let clientReads = 0;
            const adapter = {
              setup(connection) {
                setupCalls++;
                return sdk.setup(connection);
              },
              get defaultClient() {
                clientReads++;
                const client = sdk.defaultClient;
                if (!${facade} || !client) return client;
                return { context: client.context, trackTrace: client.trackTrace.bind(client) };
              },
              DistributedTracingModes: sdk.DistributedTracingModes,
            };
          `,
        },
      );
      assert.match(stderr, /Unable to verify the Application Insights v3 SDK/);
      assert.deepEqual(fixture.envelopes, []);
    });
  }
});

test('rejects an opaque legacy-shaped v3 adapter before it can change Node fatal behavior', async (t) => {
  const fixture = await localTelemetry(t);
  await assert.rejects(
    fixture.run(
      `
        assert.equal(enabledConfig.enabled, false);
        assert.equal(setupCalls, 0);
        assert.equal(clientReads, 0);
        assert.equal(sdk.defaultClient, initialClient);
        assert.deepEqual(process.listeners('unhandledRejection'), rejectionHandlers);
        assert.deepEqual(process.listeners('uncaughtExceptionMonitor'), crashMonitors);
        assert.equal(http.request, nativeRequest);
        Promise.reject(new Error('synthetic rejection after adapter was declined'));
      `,
      {
        [inlineConfiguration]: JSON.stringify({
          enableAutoCollectExceptions: true,
          instrumentationOptions: { http: { enabled: true } },
          otlpTraceExporterConfig: { enabled: true, url: `${fixture.endpoint}/v1/traces` },
        }),
      },
      {
        sdk: 'adapter',
        beforeEnable: `
          const rejectionHandlers = process.listeners('unhandledRejection');
          const crashMonitors = process.listeners('uncaughtExceptionMonitor');
          const initialClient = sdk.defaultClient;
          let setupCalls = 0;
          let clientReads = 0;
          const legacyMethods = [
            'setDistributedTracingMode', 'setAutoCollectRequests', 'setAutoCollectPerformance',
            'setAutoCollectExceptions', 'setAutoCollectDependencies', 'setAutoCollectConsole',
            'setAutoCollectPreAggregatedMetrics', 'setSendLiveMetrics', 'setInternalLogging',
            'enableWebInstrumentation',
          ];
          const adapter = {
            setup(connection) {
              setupCalls++;
              const nativeConfiguration = sdk.setup(connection);
              const legacy = { start: () => nativeConfiguration.start() };
              for (const name of legacyMethods) {
                legacy[name] = (...args) => {
                  nativeConfiguration[name](...args);
                  return legacy;
                };
              }
              return legacy;
            },
            get defaultClient() {
              clientReads++;
              const client = sdk.defaultClient;
              return client && { context: client.context, trackTrace: client.trackTrace.bind(client) };
            },
            DistributedTracingModes: sdk.DistributedTracingModes,
          };
        `,
      },
    ),
    (error) =>
      error.code === 1 &&
      /Unable to verify the Application Insights v3 SDK/.test(error.stderr) &&
      /Error: synthetic rejection after adapter was declined/.test(error.stderr),
  );
  assert.deepEqual(fixture.envelopes, []);
  assert.deepEqual(fixture.traces, []);
});

test('replays fatal telemetry only to the injected JSON ingestion destination', async (t) => {
  const programmatic = await localTelemetry(t);
  const configured = await localTelemetry(t, programmatic.certificate);
  for (const [label, connectionString, envConnection] of [
    ['explicit JSON endpoint', configured.connection, ''],
    ['environment fallback of the Azure exporter', null, configured.connection],
  ]) {
    await t.test(label, async () => {
      programmatic.envelopes.length = 0;
      configured.envelopes.length = 0;
      const options = {
        APPLICATIONINSIGHTS_CONNECTION_STRING: envConnection,
        [inlineConfiguration]: JSON.stringify({ azureMonitorExporterOptions: { connectionString } }),
      };
      await assert.rejects(programmatic.run("throw new Error('synthetic destination-test crash');", options), {
        code: 1,
      });
      await programmatic.run(
        `
      await new Promise((resolve) => setTimeout(resolve, 500));
      await sdk.defaultClient.flush();
      await sdk.defaultClient.shutdown();
    `,
        options,
      );
      assert.equal(
        programmatic.envelopes.some((envelope) => envelope.data?.baseType === 'ExceptionData'),
        false,
      );
      assert.equal(
        configured.envelopes.some((envelope) => envelope.data?.baseType === 'ExceptionData'),
        true,
      );
    });
  }
});

test('matches the wire ingestion path and retains records with an ambiguous earlier spool key', async (t) => {
  const fixture = await localTelemetry(t);
  const withEndpoint = (path) => ({
    [inlineConfiguration]: JSON.stringify({ azureMonitorExporterOptions: { endpoint: `${fixture.endpoint}${path}` } }),
  });
  const exactPath = '/collector/a//b';
  const otherPath = '/collector/a/b';
  const message = 'synthetic route-test crash';
  const crash = () =>
    assert.rejects(fixture.run(`throw new Error('${message}');`, withEndpoint(`${exactPath}/`)), { code: 1 });

  const restart = (path) =>
    fixture.run(
      `
      await sdk.defaultClient.flush();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await sdk.defaultClient.shutdown();
    `,
      withEndpoint(path),
    );
  const crashPaths = () =>
    fixture.batches
      .filter(({ items }) => items.some((item) => item.data?.baseData?.exceptions?.[0]?.message === message))
      .map(({ path }) => path);

  await crash();
  await restart(otherPath);
  assert.ok(
    fixture.batches.some(({ path }) => path === `${otherPath}/track`),
    'the other path must accept telemetry',
  );
  assert.deepEqual(crashPaths(), [], 'the crash belongs to the path with an internal double slash');
  await restart(exactPath);
  assert.deepEqual(crashPaths(), [`${exactPath}/track`]);

  await crash();
  const scope = createHash('sha256')
    .update(
      JSON.stringify([
        ['00000000-0000-0000-0000-000000000000', `${fixture.endpoint}${otherPath}`],
        'opal-sdk-config-test',
        process.cwd(),
        process.getuid?.(),
      ]),
    )
    .digest('hex');
  const oldSpool = join(fixture.directory, `opal-fatal-exceptions-${scope}`);
  const pendingSpool = readdirSync(fixture.directory)
    .filter((name) => name.startsWith('opal-fatal-exceptions-'))
    .map((name) => join(fixture.directory, name))
    .find((path) => readdirSync(path).length > 0);
  assert.ok(pendingSpool);
  if (pendingSpool !== oldSpool) renameSync(pendingSpool, oldSpool);

  await restart(otherPath);
  await restart(exactPath);
  assert.deepEqual(crashPaths(), [`${exactPath}/track`], 'the old key cannot identify which path recorded the crash');
  assert.equal(readdirSync(oldSpool).length, 1);
});

test('uses the SDK’s loaded JSON destination for regular and fatal telemetry after restarting the same SDK', async (t) => {
  const programmatic = await localTelemetry(t);
  const configured = await localTelemetry(t, programmatic.certificate);
  const options = {
    [inlineConfiguration]: JSON.stringify({ azureMonitorExporterOptions: { connectionString: configured.connection } }),
  };
  const changed = JSON.stringify({ azureMonitorExporterOptions: { connectionString: programmatic.connection } });
  await assert.rejects(
    programmatic.run(
      `
        const previous = sdk.defaultClient;
        sdk.dispose();
        await previous.shutdown();
        process.env.${inlineConfiguration} = ${JSON.stringify(changed)};
        new AppInsights(sdk).enable(true, ${JSON.stringify(programmatic.connection)}, 'opal-sdk-config-test');
        sdk.defaultClient.trackTrace({ message: 'synthetic log after SDK restart' });
        await sdk.defaultClient.flush();
        throw new Error('synthetic crash after SDK restart');
      `,
      options,
    ),
    { code: 1 },
  );
  const sawRestartLog = (envelopes) =>
    envelopes.some((envelope) => envelope.data?.baseData?.message === 'synthetic log after SDK restart');
  assert.equal(sawRestartLog(configured.envelopes), true);
  assert.equal(sawRestartLog(programmatic.envelopes), false);

  await programmatic.run(
    `
      await new Promise((resolve) => setTimeout(resolve, 500));
      await sdk.defaultClient.flush();
      await sdk.defaultClient.shutdown();
    `,
    options,
  );
  assert.equal(
    programmatic.envelopes.some((envelope) => envelope.data?.baseType === 'ExceptionData'),
    false,
  );
  assert.equal(
    configured.envelopes.some((envelope) => envelope.data?.baseType === 'ExceptionData'),
    true,
  );
});

test('skips telemetry startup, crash persistence, and replay when the OpenTelemetry SDK is disabled', async (t) => {
  const fixture = await localTelemetry(t);
  const rejection = "Promise.reject(new Error('synthetic telemetry-disabled rejection'));";
  await assert.rejects(fixture.run(rejection), { code: 1 });
  const name = readdirSync(fixture.directory).find((file) => file.startsWith('opal-fatal-exceptions-'));
  assert.ok(name, 'the first process must save a record for the opt-out test');
  const spool = join(fixture.directory, name);
  const files = readdirSync(spool);
  assert.equal(files.length, 1);
  const options = { OTEL_SDK_DISABLED: ' TrUe ' };

  await fixture.run(
    'assert.equal(enabledConfig.enabled, false); await new Promise((resolve) => setTimeout(resolve, 500));',
    options,
  );
  await assert.rejects(fixture.run(rejection, options, { sdk: '' }), { code: 1 });
  assert.deepEqual(readdirSync(spool), files, 'disabled processes must leave the existing spool intact');
  assert.equal(
    fixture.envelopes.some((envelope) => envelope.data?.baseType === 'ExceptionData'),
    false,
  );
});

test(
  'Redis dependencies contain the command alone, even with vendor JSON',
  { skip: !process.env.OPAL_TEST_REDIS_PORT },
  async (t) => {
    const fixture = await localTelemetry(t);
    const marker = randomUUID();
    const options = {
      [inlineConfiguration]: JSON.stringify({
        instrumentationOptions: { redis: { enabled: true }, redis4: { enabled: true } },
        otlpTraceExporterConfig: { enabled: true, url: fixture.endpoint + '/v1/traces' },
      }),
    };
    await fixture.run(
      `
    const {createClient} = await import('redis');
    const client = createClient({ socket: {host: '127.0.0.1',port:Number(process.env.OPAL_TEST_REDIS_PORT),reconnectStrategy:false} });
    await client.connect();
    await client.eval('return 1',{keys:[process.env.MARKER],arguments:[process.env.MARKER]});
    client.destroy();
    await sdk.defaultClient.flush();
    await sdk.defaultClient.shutdown();
  `,
      { ...options, MARKER: marker },
    );
    const dependencies = fixture.envelopes.filter((item) => item.data?.baseType === 'RemoteDependencyData');
    assert.ok(dependencies.some((item) => item.data.baseData.name?.toUpperCase().includes('EVAL')));
    assert.ok(!JSON.stringify([fixture.envelopes, fixture.traces]).includes(marker));
  },
);
