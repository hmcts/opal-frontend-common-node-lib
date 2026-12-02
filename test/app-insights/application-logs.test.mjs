import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import { Logger } from '@hmcts/nodejs-logging';
import { trace } from '@opentelemetry/api';
import { enableApplicationLogCollection } from '../../dist/app-insights/application-logs.js';
import { AppInsights } from '../../dist/app-insights/index.js';
import { createLocalCertificate, receiveTelemetry } from './local-ingestion.mjs';

test('leaves unsupported and immutable logging transports alone', (t) => {
  const logger = t.mock.method(Logger, 'getLogger', () => ({}));
  const client = { trackTrace: () => assert.fail('Unexpected log export') };
  assert.doesNotThrow(() => enableApplicationLogCollection(client, undefined, true));

  const log = () => {};
  const console = Object.create(Object.freeze({ log }));
  console.timestamp = () => '';
  logger.mock.mockImplementation(() => ({ transports: { console } }));
  assert.doesNotThrow(() => enableApplicationLogCollection(client, undefined, true));
  assert.equal(console.log, log);
});

test('respects the resolved Winston instrumentation opt-out', (t) => {
  const logger = t.mock.method(Logger, 'getLogger', () => ({}));
  enableApplicationLogCollection({ trackTrace: () => assert.fail('Unexpected log export') }, undefined, false);
  assert.equal(logger.mock.callCount(), 0);
});

test('leaves a Winston transport patched by the previous bridge version alone', (t) => {
  const log = () => {};
  const prototype = { log, [Symbol.for('hmcts.opal.applicationInsights.winston2')]: true };
  const console = Object.create(prototype);
  console.timestamp = () => '';
  t.mock.method(Logger, 'getLogger', () => ({ transports: { console } }));

  const client = { trackTrace: () => assert.fail('Unexpected log export') };
  assert.doesNotThrow(() => enableApplicationLogCollection(client, undefined, true));
  assert.equal(console.log, log);
});

async function localIngestion(t) {
  const directory = mkdtempSync(join(tmpdir(), 'opal-application-logs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = createLocalCertificate(directory);
  const defaultCertificates = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaultCertificates, certificate.cert]);
  const envelopes = [];
  const ingestion = https.createServer(certificate, receiveTelemetry(envelopes));
  await new Promise((resolve) => ingestion.listen(0, '127.0.0.1', resolve));

  process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = 'true';
  process.env.APPLICATIONINSIGHTS_SDKSTATS_DISABLED = 'true';
  process.env.WEBSITE_SITE_NAME = 'local-ingestion-test';
  const sdk = (await import('applicationinsights')).default;
  t.after(async () => {
    await disposeSdk(sdk);
    await new Promise((resolve) => ingestion.close(resolve));
    tls.setDefaultCACertificates(defaultCertificates);
  });

  const endpoint = `https://127.0.0.1:${ingestion.address().port}`;
  const connectionString = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;
  return { connectionString, envelopes, sdk };
}

async function disposeSdk(sdk) {
  const { defaultClient } = sdk;
  sdk.dispose();
  await defaultClient?.shutdown();
}

function applicationLogs(envelopes) {
  return envelopes.filter(
    (envelope) => envelope.data.baseType === 'MessageData' && envelope.data.baseData.properties?.logger,
  );
}

test('exports enabled HMCTS logs to Application Insights with their level and operation', async (t) => {
  const { connectionString, envelopes, sdk } = await localIngestion(t);
  delete process.env.APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL;
  process.env.LOG_LEVEL = 'INFO';
  const startupLogger = Logger.getLogger('startup-logger');
  process.env.LOG_LEVEL = 'OFF';
  const disabledLogger = Logger.getLogger('disabled-logger');

  new AppInsights().enable(false, connectionString, 'opal-test');
  startupLogger.info('Before monitoring started');
  new AppInsights().enable(true, connectionString, 'opal-test');
  startupLogger.info('Application log message');

  enableApplicationLogCollection(sdk.defaultClient, undefined, true);
  process.env.LOG_LEVEL = 'DEBUG';
  const lateLogger = Logger.getLogger('late-logger');
  startupLogger.debug('Filtered debug message');
  disabledLogger.error('Disabled error message');
  console.info('Raw console message');
  lateLogger.debug('Enabled debug message');
  lateLogger.warn('Formatted %s', 'warning', { fixture: 'local-diagnostic-details' });
  Logger.getLogger('opalApiProxy').info('client ip: local-address-marker');
  Logger.getLogger('server').error('Unhandled error processing GET /route?fixture=local-route-marker');

  const operation = trace.getTracer('application-logs-test').startActiveSpan('operation', (span) => {
    lateLogger.error('Application error message', new Error('Local error details'));
    span.end();
    return span.spanContext();
  });
  await sdk.defaultClient.flush();

  const messages = envelopes.filter((envelope) => envelope.data.baseType === 'MessageData');
  assert.deepEqual(
    applicationLogs(envelopes).map((envelope) => {
      const { message, severityLevel, properties } = envelope.data.baseData;
      return [message, severityLevel, properties.logger];
    }),
    [
      ['Application log message', 'Information', 'startup-logger'],
      ['Enabled debug message', 'Verbose', 'late-logger'],
      ['Formatted warning', 'Warning', 'late-logger'],
      ['client ip: [redacted]', 'Information', 'opalApiProxy'],
      ['Unhandled error processing request', 'Error', 'server'],
      ['Application error message', 'Error', 'late-logger'],
    ],
  );
  const error = messages.find((envelope) => envelope.data.baseData.message === 'Application error message');
  assert.equal(error.tags['ai.operation.id'], operation.traceId);
  assert.equal(error.tags['ai.operation.parentId'], operation.spanId);
  assert.equal(error.tags['ai.cloud.role'], 'opal-test');
  const serialized = JSON.stringify(messages);
  for (const excluded of [
    'Before monitoring started',
    'Filtered debug message',
    'Disabled error message',
    'Raw console message',
    'local-diagnostic-details',
    'Local error details',
    'local-address-marker',
    'local-route-marker',
  ]) {
    assert.ok(!serialized.includes(excluded), excluded);
  }
});

for (const [level, expectedMessages] of [
  ['NONE', []],
  ['ERROR', ['Error with ERROR threshold']],
  ['WARN', ['Warning with WARN threshold', 'Error with WARN threshold']],
]) {
  test(`honors the ${level} instrumentation threshold while keeping local logging`, async (t) => {
    const { connectionString, envelopes, sdk } = await localIngestion(t);
    process.env.APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL = level;
    process.env.LOG_LEVEL = 'DEBUG';
    const logger = Logger.getLogger(`threshold-${level}`);
    new AppInsights().enable(true, connectionString, 'opal-test');

    const output = [];
    const transport = logger.transports.console;
    transport.on('logged', () => output.push('logged'));
    logger.info(`Info with ${level} threshold`);
    logger.warn(`Warning with ${level} threshold`);
    logger.error(`Error with ${level} threshold`);
    await sdk.defaultClient.flush();

    assert.deepEqual(output, ['logged', 'logged', 'logged']);
    assert.deepEqual(
      applicationLogs(envelopes).map((envelope) => envelope.data.baseData.message),
      expectedMessages,
    );
    assert.ok(
      envelopes.some(
        (envelope) =>
          envelope.data.baseType === 'MessageData' && envelope.data.baseData.message === 'App insights activated',
      ),
    );
  });
}

test('sends existing Winston loggers to the new client after disposing the SDK', async (t) => {
  const { connectionString, envelopes, sdk } = await localIngestion(t);
  delete process.env.APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL;
  process.env.LOG_LEVEL = 'INFO';
  const logger = Logger.getLogger('restart-logger');
  const appInsights = new AppInsights();

  appInsights.enable(true, connectionString, 'opal-before-restart');
  assert.equal(process.env.APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL, undefined);
  const initialClient = sdk.defaultClient;
  logger.info('Application log before SDK restart');
  await initialClient.flush();
  await disposeSdk(sdk);

  appInsights.enable(true, connectionString, 'opal-after-restart');
  assert.notEqual(sdk.defaultClient, initialClient);
  logger.info('Application log after SDK restart');
  await sdk.defaultClient.flush();

  assert.deepEqual(
    applicationLogs(envelopes).map((envelope) => [envelope.data.baseData.message, envelope.tags['ai.cloud.role']]),
    [
      ['Application log before SDK restart', 'opal-before-restart'],
      ['Application log after SDK restart', 'opal-after-restart'],
    ],
  );
});
