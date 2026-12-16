import type * as OpenTelemetry from '@opentelemetry/api';
import { loadTelemetryModule } from './runtime.js';

export function getActiveOperationId(): string | undefined {
  const { isSpanContextValid, trace } = loadTelemetryModule<typeof OpenTelemetry>('@opentelemetry/api');
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext) ? spanContext.traceId : undefined;
}
