import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type { ArgumentsHost } from '@nestjs/common';
import { ErrorFilter } from '../../src/core/errors.js';

/** Runs the filter on one error and returns the status and body it sent. */
function respond(err: unknown, requestId: string | undefined = 'req-1') {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    getHeader: (name: string) => (name === 'x-request-id' ? requestId : undefined),
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: unknown) {
      sent.body = body;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  new ErrorFilter().catch(err, host);
  return sent;
}

describe('ErrorFilter', () => {
  it('keeps the status and message, and moves extra fields into details', () => {
    expect(respond(new NotFoundException('exception not found'))).toEqual({
      status: 404,
      body: { error: { code: 'not_found', message: 'exception not found', request_id: 'req-1' } },
    });
    expect(
      respond(
        new ConflictException({
          message: 'orders exist with different data',
          conflicts: [{ order_ref: 'A' }],
        }),
      ),
    ).toEqual({
      status: 409,
      body: {
        error: {
          code: 'conflict',
          message: 'orders exist with different data',
          details: { conflicts: [{ order_ref: 'A' }] },
          request_id: 'req-1',
        },
      },
    });
    expect(respond(new BadRequestException(['a is required', 'b is required'])).body).toMatchObject({
      error: { code: 'bad_request', message: 'a is required; b is required' },
    });
  });

  it('answers an unexpected error with a bare 500 and logs it, leaking nothing', () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const sent = respond(new Error('connection to db-internal:5432 refused'));
    expect(sent).toEqual({
      status: 500,
      body: { error: { code: 'internal_error', message: 'internal error', request_id: 'req-1' } },
    });
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500, error: 'connection to db-internal:5432 refused' }),
    );
    logged.mockRestore();
  });

  it('passes on an exposed client error from Express middleware, but not an unexposed one', () => {
    const parse = Object.assign(new SyntaxError('Unexpected end of JSON input'), {
      status: 400,
      expose: true,
    });
    expect(respond(parse)).toMatchObject({ status: 400, body: { error: { code: 'bad_request' } } });
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const hidden = Object.assign(new Error('secret detail'), { status: 400, expose: false });
    expect(respond(hidden)).toMatchObject({ status: 500, body: { error: { message: 'internal error' } } });
    logged.mockRestore();
  });

  describe('trace id', () => {
    const manager = new AsyncLocalStorageContextManager();
    beforeAll(() => context.setGlobalContextManager(manager.enable()));
    afterAll(() => {
      manager.disable();
      context.disable();
    });
    const inSpan = (traceFlags: number, fn: () => void) =>
      context.with(
        trace.setSpan(
          context.active(),
          trace.wrapSpanContext({
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            spanId: '00f067aa0ba902b7',
            traceFlags,
          }),
        ),
        fn,
      );

    it('is added only for a recorded trace', () => {
      inSpan(TraceFlags.SAMPLED, () =>
        expect(respond(new NotFoundException()).body).toMatchObject({
          error: { trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' },
        }),
      );
      inSpan(TraceFlags.NONE, () =>
        expect((respond(new NotFoundException()).body as { error: object }).error).not.toHaveProperty(
          'trace_id',
        ),
      );
    });
  });
});
