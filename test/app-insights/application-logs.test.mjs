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
  const client = { config: { noPatchModules: '' }, trackTrace: () => assert.fail('Unexpected log export') };
  assert.doesNotThrow(() => enableApplicationLogCollection(client));

  const log = () => {};
  const console = Object.create(Object.freeze({ log }));
  console.timestamp = () => '';
  logger.mock.mockImplementation(() => ({ transports: { console } }));
  assert.doesNotThrow(() => enableApplicationLogCollection(client));
  assert.equal(console.log, log);
});

test('respects the SDK opt-out for external logger instrumentation', (t) => {
  const logger = t.mock.method(Logger, 'getLogger', () => ({}));
  for (const config of [
    { noDiagnosticChannel: true, noPatchModules: '' },
    { noPatchModules: 'redis,winston' },
    { enableAutoCollectExternalLoggers: false, noPatchModules: '' },
  ]) {
    enableApplicationLogCollection({ config, trackTrace: () => assert.fail('Unexpected log export') });
  }
  assert.equal(logger.mock.callCount(), 0);
});

test('exports enabled HMCTS logs to Application Insights with their level and operation', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'opal-application-logs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const certificate = createLocalCertificate(directory);
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), certificate.cert]);
  const envelopes = [];
  const ingestion = https.createServer(certificate, receiveTelemetry(envelopes));
  await new Promise((resolve) => ingestion.listen(0, '127.0.0.1', resolve));

  let sdk;
  t.after(async () => {
    await sdk?.defaultClient?.shutdown();
    await new Promise((resolve) => ingestion.close(resolve));
  });

  process.env.LOG_LEVEL = 'INFO';
  const startupLogger = Logger.getLogger('startup-logger');
  process.env.LOG_LEVEL = 'OFF';
  const disabledLogger = Logger.getLogger('disabled-logger');

  process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = 'true';
  process.env.APPLICATIONINSIGHTS_SDKSTATS_DISABLED = 'true';
  process.env.WEBSITE_SITE_NAME = 'local-ingestion-test';
  const endpoint = `https://127.0.0.1:${ingestion.address().port}`;
  const connectionString = `InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint}`;
  new AppInsights().enable(false, connectionString, 'opal-test');
  startupLogger.info('Before monitoring started');
  new AppInsights().enable(true, connectionString, 'opal-test');
  sdk = (await import('applicationinsights')).default;
  startupLogger.info('Application log message');

  enableApplicationLogCollection(sdk.defaultClient);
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
    messages
      .filter((envelope) => envelope.data.baseData.properties?.logger)
      .map((envelope) => {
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
