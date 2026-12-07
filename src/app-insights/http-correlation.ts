import { createHash } from 'node:crypto';
import { IncomingMessage, type ClientRequest, type RequestOptions } from 'node:http';
import type * as OpenTelemetry from '@opentelemetry/api';
import type { AzureMonitorOpenTelemetryOptions } from 'applicationinsights';
import { loadTelemetryModule } from './runtime.js';

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const LEGACY_REQUEST_ID = /^\|?([0-9a-f]{32})(?:\.([^\s]*))?$/i;
const HEX_SPAN_ID = /^(?!0{16}$)[\da-f]{16}$/i;
const insertedTraceparents = new WeakSet<IncomingMessage>();
const incomingTraceFlags = new WeakMap<OpenTelemetry.Span, number>();

export const traceFlagsProcessor: NonNullable<AzureMonitorOpenTelemetryOptions['spanProcessors']>[number] = {
  onStart(span, parentContext) {
    const { trace } = loadTelemetryModule<typeof OpenTelemetry>('@opentelemetry/api');
    const parent = trace.getSpan(parentContext);
    if (parent) incomingTraceFlags.set(span, incomingTraceFlags.get(parent) ?? parent.spanContext().traceFlags);
  },
  onEnd() {},
  async forceFlush() {},
  async shutdown() {},
};

function applyLegacyTraceparent(request: IncomingMessage): void {
  const { traceparent, tracestate, 'request-id': requestId } = request.headers;
  if (traceparent || tracestate || typeof requestId !== 'string') return;

  const legacyId = LEGACY_REQUEST_ID.exec(requestId);
  if (!legacyId || /^0{32}$/.test(legacyId[1])) return;

  // W3C requires a 16-digit parent ID. Keep it when one is present and derive
  // one for old hierarchical Request-Ids so their trace root can still be used.
  const leaf = (legacyId[2] ?? '').split('.').findLast(Boolean);
  const parentId =
    leaf && HEX_SPAN_ID.test(leaf) ? leaf : createHash('sha256').update(requestId).digest('hex').slice(0, 16);
  request.headers['traceparent'] = `00-${legacyId[1].toLowerCase()}-${parentId.toLowerCase()}-01`;
  insertedTraceparents.add(request);
}

export const httpCorrelation = {
  enabled: true,

  startIncomingSpanHook(request: IncomingMessage): OpenTelemetry.Attributes {
    applyLegacyTraceparent(request);
    // The HTTP instrumentation merges hook attributes before creating the span.
    return { 'url.query': undefined };
  },

  ignoreOutgoingRequestHook(options: RequestOptions): boolean {
    // The instrumentation copies header arrays to an object, losing their names and values.
    return Array.isArray(options.headers);
  },

  requestHook(span: OpenTelemetry.Span, request: ClientRequest | IncomingMessage): void {
    if (request instanceof IncomingMessage) {
      if (insertedTraceparents.delete(request)) delete request.headers['traceparent'];
      return;
    }

    const { traceId, spanId } = span.spanContext();
    const outgoing = request.getHeader('traceparent');
    const child = typeof outgoing === 'string' ? TRACEPARENT_PATTERN.exec(outgoing) : null;
    if (child?.[1] === traceId && child[2] === spanId) {
      request.setHeader('request-id', `|${traceId}.${spanId}.`);
      // Keep the original sampling flags downstream while recording spans using
      // the server's own Application Insights sampling configuration.
      const traceFlags = incomingTraceFlags.get(span);
      if (traceFlags !== undefined) {
        request.setHeader('traceparent', `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`);
      }
    }
  },

  responseHook(span: OpenTelemetry.Span, response: IncomingMessage): void {
    if (response instanceof IncomingMessage && response.statusCode && response.statusCode >= 400) {
      // The proxy may close a gateway response before its body ends. Record the
      // failed status from the headers before the SDK ends the dependency span.
      const { SpanStatusCode } = loadTelemetryModule<typeof OpenTelemetry>('@opentelemetry/api');
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
  },
};
