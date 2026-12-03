import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  const ingestion = receiveTelemetry(envelopes);
  const server = createServer(certificate, async (req, res) => {
    if (req.url === '/v1/traces') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      traces.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
      return;
    }
    await ingestion(req, res);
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
          assert.equal(sdk.defaultClient._isInitialized, false);
          assert.deepEqual(process.listeners('uncaughtExceptionMonitor'), crashMonitors);
        `,
        {},
        {
          sdk: 'adapter',
          beforeEnable: `
            const crashMonitors = process.listeners('uncaughtExceptionMonitor');
            const adapter = {
              setup: (connection) => sdk.setup(connection),
              get defaultClient() {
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

test('matches equivalent exporter routes without replaying to a different path on the same host', async (t) => {
  const fixture = await localTelemetry(t);
  const withEndpoint = (path) => ({
    [inlineConfiguration]: JSON.stringify({ azureMonitorExporterOptions: { endpoint: `${fixture.endpoint}${path}` } }),
  });
  const message = 'synthetic route-test crash';
  await assert.rejects(fixture.run(`throw new Error('${message}');`, withEndpoint('/custom/v2.1/')), { code: 1 });

  const restart = (path) =>
    fixture.run(
      `
      await sdk.defaultClient.flush();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await sdk.defaultClient.shutdown();
    `,
      withEndpoint(path),
    );
  const receivedCrash = () =>
    fixture.envelopes.some((item) => item.data?.baseData?.exceptions?.[0]?.message === message);
  await restart('/other/v2.1');
  assert.equal(receivedCrash(), false);
  await restart('/custom/v2.1#fragment');
  assert.equal(receivedCrash(), false);
  await restart('/custom//v2.1');
  assert.equal(receivedCrash(), true);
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
