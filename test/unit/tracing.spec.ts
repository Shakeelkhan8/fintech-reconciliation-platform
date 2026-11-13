import type { Job } from 'bullmq';
import { jobTraceId } from '../../src/core/tracing.js';

const jobWith = (metadata?: string) =>
  ({ opts: { telemetry: metadata === undefined ? undefined : { metadata } } }) as Job;

describe('jobTraceId', () => {
  it('reads the trace id from the traceparent BullMQ stored', () => {
    const metadata = JSON.stringify({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    expect(jobTraceId(jobWith(metadata))).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('has none for a trace that was not sampled, so a logged id always exists in the backend', () => {
    const metadata = JSON.stringify({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00',
    });
    expect(jobTraceId(jobWith(metadata))).toBeUndefined();
  });

  it('has none for an untraced job or unreadable metadata', () => {
    expect(jobTraceId(jobWith())).toBeUndefined();
    expect(jobTraceId(jobWith('{}'))).toBeUndefined();
    expect(jobTraceId(jobWith('not json'))).toBeUndefined();
  });
});
