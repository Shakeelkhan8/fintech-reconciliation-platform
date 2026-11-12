// Loaded with `node --import ./dist/tracing.js` so it runs before the app. Tracing is off
// unless an OTLP endpoint is configured; the exporter reads the standard OTEL_* variables.
import { register } from 'node:module';

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
  // ES modules can only be patched through a loader hook registered before they are imported,
  // hence the dynamic imports below.
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  const { startTracing } = await import('./core/tracing.js');
  const { BatchSpanProcessor } = await import('@opentelemetry/sdk-trace');
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
  startTracing(
    process.env.OTEL_SERVICE_NAME ?? 'recon',
    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
  );
}
