import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http, { request as httpRequest } from 'node:http';
import https, { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import tls from 'node:tls';
import { promisify } from 'node:util';
import express from 'express';
import { AppInsights } from '../../dist/app-insights/index.js';
import opalApiProxy from '../../dist/proxy/opal-api-proxy/index.js';
import { createLocalCertificate, receiveTelemetry } from './local-ingestion.mjs';

const servers = [];
const exec = promisify(execFile);
const browserRequest = http.request;
const browserTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const baseRoute = '/opal-fines-service/minor-creditors';
let appInsightsSdk;

async function listen(server) {
  servers.push(server);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const address = server.address();
  assert.notEqual(address, null);
  assert.notEqual(typeof address, 'string');

  return {
    host: '127.0.0.1',
    port: address.port,
  };
}

async function request({ host, port }, path, headers) {
  return new Promise((resolve, reject) => {
    browserRequest(
      {
        hostname: host,
        port,
        path,
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(body) });
          } catch (error) {
            reject(error);
          }
        });
      },
    )
      .on('error', reject)
      .end();
  });
}

after(async () => {
  await appInsightsSdk?.defaultClient?.shutdown();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

test('instrumented proxy correlates gateway errors, outgoing headers and exported telemetry', async (t) => {
  let upstreamHeaders;
  let upstreamUrl;
  const upstream = await listen(
    http.createServer((req, res) => {
      upstreamHeaders = req.headers;
      upstreamUrl = req.url;
      res.writeHead(504, { 'Content-Type': 'text/html' });
      res.end('Gateway Timeout');
    }),
  );
  const envelopes = [];
  const directory = mkdtempSync(join(tmpdir(), 'opal-ingestion-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = createLocalCertificate(directory);
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), certificate.cert]);
  const ingestion = await listen(https.createServer(certificate, receiveTelemetry(envelopes)));

  const app = express();
  app.use((req, _res, next) => {
    req.session = {};
    next();
  });
  app.use('/opal-fines-service', opalApiProxy(`http://${upstream.host}:${upstream.port}`, false, 100));

  process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = 'true';
  process.env.APPLICATIONINSIGHTS_SDKSTATS_DISABLED = 'true';
  process.env.WEBSITE_SITE_NAME = 'local-ingestion-test';
  const endpoint = `https://${ingestion.host}:${ingestion.port}`;
  const connectionString = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;
  appInsightsSdk = (await import('applicationinsights')).default;
  const initialSpanAttributes = [];
  const setAzureMonitorOptions = appInsightsSdk.Configuration.setAzureMonitorOptions;
  t.mock.method(appInsightsSdk.Configuration, 'setAzureMonitorOptions', (options) =>
    setAzureMonitorOptions({
      ...options,
      spanProcessors: [
        ...options.spanProcessors,
        {
          onStart: (span) => initialSpanAttributes.push({ ...span.attributes }),
          onEnd() {},
          async forceFlush() {},
          async shutdown() {},
        },
      ],
    }),
  );
  new AppInsights().enable(true, connectionString, 'opal-test');
  const proxy = await listen(http.createServer(app));

  const [, browserTraceId, browserSpanId, browserTraceFlags] = browserTraceparent.split('-');
  const legacyTraceId = '123456789abcdef0123456789abcdef0';
  const cases = [
    {
      name: 'w3c',
      headers: { traceparent: browserTraceparent, 'request-id': `|${legacyTraceId}.1.` },
      traceId: browserTraceId,
      parentId: browserSpanId,
    },
    {
      name: 'unsampled-w3c',
      headers: { traceparent: `${browserTraceparent.slice(0, -2)}00` },
      traceId: browserTraceId,
      parentId: browserSpanId,
      traceFlags: '00',
    },
    { name: 'legacy', headers: { 'request-id': `|${legacyTraceId}.1.2.` }, traceId: legacyTraceId },
    { name: 'generated', headers: {} },
  ];

  for (const { name, headers, traceId, parentId, traceFlags = browserTraceFlags } of cases) {
    await t.test(name, async () => {
      const path = `${baseRoute}/${name}`;
      const { status, body } = await request(proxy, path, headers);
      assert.equal(status, 504);
      assert.match(body.operation_id, /^(?!0{32}$)[0-9a-f]{32}$/);
      if (traceId) assert.equal(body.operation_id, traceId);

      assert.ok(upstreamHeaders.traceparent);
      const [version, upstreamTraceId, spanId, flags] = upstreamHeaders.traceparent.split('-');
      assert.equal(version, '00');
      assert.equal(upstreamTraceId, body.operation_id);
      assert.match(spanId, /^(?!0{16}$)[0-9a-f]{16}$/);
      assert.notEqual(spanId, parentId);
      assert.equal(flags, traceFlags);
      assert.equal(upstreamHeaders['request-id'], `|${upstreamTraceId}.${spanId}.`);

      await appInsightsSdk.defaultClient.flush();
      const serverRequest = envelopes.find(
        (item) => item.data.baseType === 'RequestData' && new URL(item.data.baseData.url).pathname === path,
      );
      const dependency = envelopes.find(
        (item) => item.data.baseType === 'RemoteDependencyData' && item.data.baseData.id === spanId,
      );
      assert.ok(serverRequest);
      assert.ok(dependency);
      assert.equal(serverRequest.tags['ai.operation.id'], upstreamTraceId);
      assert.equal(dependency.tags['ai.operation.id'], upstreamTraceId);
      assert.equal(dependency.data.baseData.resultCode, '504');
      assert.equal(dependency.data.baseData.success, false);
      if (parentId) assert.equal(serverRequest.tags['ai.operation.parentId'], parentId);
      assert.equal(dependency.tags['ai.operation.parentId'], serverRequest.data.baseData.id);
      assert.equal(serverRequest.tags['ai.cloud.role'], 'opal-test');
    });
  }

  await t.test('removes inbound queries from new spans and forwards the original URL', async () => {
    const path = `${baseRoute}/query-check`;
    const query = 'view=local-fixture';
    const { status } = await request(proxy, `${path}?${query}`, {});
    assert.equal(status, 504);
    assert.equal(upstreamUrl, `/minor-creditors/query-check?${query}`);
    const attributes = initialSpanAttributes.find((item) => item['url.path'] === path);
    assert.ok(attributes);
    assert.equal(attributes['url.query'], undefined);
  });

  await t.test('outgoing requests preserve array-form headers', async () => {
    const status = await new Promise((resolve, reject) => {
      http
        .request(
          {
            hostname: upstream.host,
            port: upstream.port,
            headers: ['Host', `${upstream.host}:${upstream.port}`, 'X-Review', 'first', 'X-Review', 'second'],
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        )
        .on('error', reject)
        .end();
    });
    assert.equal(status, 504);
    assert.equal(upstreamHeaders['x-review'], 'first, second');
  });

  await t.test('HTTP URL objects retain decoded credentials', async () => {
    const authorization = `Basic ${Buffer.from('fixture user:local@value').toString('base64')}`;
    const target = await listen(
      http.createServer((req, res) => {
        res.writeHead(req.headers.authorization === authorization ? 200 : 401);
        res.end();
      }),
    );
    const url = new URL(`http://${target.host}:${target.port}/url-auth`);
    url.username = 'fixture user';
    url.password = 'local@value';
    const status = await new Promise((resolve, reject) => {
      http
        .request(url, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        })
        .on('error', reject)
        .end();
    });
    assert.equal(status, 200);
  });

  await t.test('HTTPS URL objects retain attached headers and explicit options take precedence', async () => {
    const target = await listen(
      https.createServer(certificate, (req, res) => {
        const values = req.headersDistinct['x-review'];
        const valid = req.method === 'HEAD' && values?.length === 2 && values[0] === 'first' && values[1] === 'second';
        res.writeHead(valid ? 204 : 400);
        res.end();
      }),
    );
    const url = new URL(`https://${target.host}/url-options`);
    url.defaultPort = target.port;
    url.method = 'GET';
    url.headers = ['Host', `${target.host}:${target.port}`, 'X-Review', 'first', 'X-Review', 'second'];
    const status = await new Promise((resolve, reject) => {
      httpsGet(url, { method: 'HEAD' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(status, 204);
  });

  await t.test('restores and reactivates the native HTTP bindings when the SDK restarts', async () => {
    const instrumented = http.request;
    assert.equal(httpRequest, instrumented);

    const { defaultClient } = appInsightsSdk;
    appInsightsSdk.dispose();
    await defaultClient.shutdown();
    assert.equal(http.request, browserRequest);
    assert.equal(httpRequest, browserRequest);

    new AppInsights().enable(true, connectionString, 'opal-test');
    assert.notEqual(http.request, browserRequest);
    assert.notEqual(http.request, instrumented);
    assert.equal(httpRequest, http.request);
  });

  for (const [name, outgoingOnly] of [
    ['preserves a third-party HTTP wrapper when Application Insights HTTP is disabled', false],
    ['preserves a third-party HTTP wrapper when Application Insights outgoing HTTP is disabled', true],
  ]) {
    await t.test(name, async () => {
      const script = `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import sdk from 'applicationinsights';
      import { AppInsights } from './dist/app-insights/index.js';

      if (${outgoingOnly}) {
        const setOptions = sdk.Configuration.setAzureMonitorOptions;
        sdk.Configuration.setAzureMonitorOptions = (options) => setOptions({
          ...options,
          instrumentationOptions: {
            ...options.instrumentationOptions,
            http: { ...options.instrumentationOptions.http, disableOutgoingRequestInstrumentation: true },
          },
        });
      }

      const originalRequest = http.request;
      const observed = [];
      function wrappedRequest(...args) {
        observed.push(args[0]);
        return originalRequest.apply(this, args);
      }
      wrappedRequest.__unwrap = () => { http.request = originalRequest; };
      http.request = wrappedRequest;

      new AppInsights().enable(true, ${JSON.stringify(connectionString)}, 'opal-test');
      try {
        const target = new URL(${JSON.stringify(`http://${upstream.host}:${upstream.port}/http-opt-out`)});
        await new Promise((resolve, reject) => {
          http.request(target, (response) => {
            response.resume();
            response.on('end', resolve);
          }).on('error', reject).end();
        });
        const resolved = sdk.defaultClient.config.parseConfig().instrumentationOptions.http;
        assert.equal(resolved.enabled, ${outgoingOnly});
        assert.equal(Boolean(resolved.disableOutgoingRequestInstrumentation), ${outgoingOnly});
        assert.deepEqual(observed, [target]);
      } finally {
        await sdk.defaultClient.shutdown();
      }
      assert.equal(http.request, wrappedRequest);
    `;
      await exec(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          APPLICATION_INSIGHTS_NO_PATCH_MODULES: outgoingOnly ? '' : 'http',
          NODE_EXTRA_CA_CERTS: certificate.certPath,
        },
        timeout: 15_000,
      });
    });
  }
});
