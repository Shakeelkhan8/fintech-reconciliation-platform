import { register } from 'node:module';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

// Same setup as src/tracing.ts, with spans kept in memory. Must load before the harness, so
// http, express and pg are patched when the app imports them.
register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
const { startTracing } = await import('../../src/core/tracing.js');

export const spans = new InMemorySpanExporter();
startTracing('recon-test', new SimpleSpanProcessor({ exporter: spans }));
