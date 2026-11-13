import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type { NextFunction, Request, Response } from 'express';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import request from 'supertest';
import { createLogger, logContext, NestLogger, requestLogging } from '../../src/core/logging.js';

/** A logger whose lines are kept as parsed objects. */
function capture() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ write: (line: string) => void lines.push(JSON.parse(line)) });
  return { log, lines };
}

describe('NestLogger', () => {
  it('writes JSON lines with the level, message and Nest context', () => {
    const { log, lines } = capture();
    const nest = new NestLogger(log);
    nest.log('started', 'NestApplication');
    nest.error('boom', 'Error: boom\n    at handler (app.js:1:1)', 'ExceptionsHandler');
    nest.warn(
      { msg: 'webhook delivery failed', event_id: 'e1', attempt: 2, trace_id: undefined },
      'Webhooks',
    );
    nest.error(new Error('bad input'));

    expect(lines.map(({ level, msg, context: ctx }) => ({ level, msg, ctx }))).toEqual([
      { level: 'info', msg: 'started', ctx: 'NestApplication' },
      { level: 'error', msg: 'boom', ctx: 'ExceptionsHandler' },
      { level: 'warn', msg: 'webhook delivery failed', ctx: 'Webhooks' },
      { level: 'error', msg: 'bad input', ctx: undefined },
    ]);
    expect(lines[1].stack).toContain('at handler');
    expect(lines[2]).toMatchObject({ event_id: 'e1', attempt: 2 });
    expect(lines[2]).not.toHaveProperty('trace_id');
    expect(lines[3].err).toMatchObject({ type: 'Error', message: 'bad input' });
    expect(typeof lines[0].time).toBe('string');
  });
});

describe('requestLogging', () => {
  /** A bare HTTP server running the middleware; the handler logs once and sets a tenant like the guard. */
  function server() {
    const { log, lines } = capture();
    const middleware = requestLogging(log);
    const app = createServer((req: IncomingMessage, res: ServerResponse) => {
      middleware(
        req as Request,
        res as unknown as Response,
        (async () => {
          const tenant = new URL(req.url ?? '/', 'http://x').searchParams.get('tenant');
          await new Promise((r) => setTimeout(r, tenant === 'slow' ? 30 : 0)); // let requests interleave
          logContext.getStore()!.tenant_id = tenant ?? undefined;
          log.info('handling');
          res.statusCode = 201;
          res.end();
        }) as NextFunction,
      );
    });
    return { app, lines };
  }

  it('gives each request an id, returns it, and logs one access line', async () => {
    const { app, lines } = server();
    const res = await request(app).get('/v1/things?tenant=t1');
    const id = res.headers['x-request-id'];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ msg: 'handling', request_id: id, tenant_id: 't1' });
    expect(lines[1]).toMatchObject({ msg: 'request', request_id: id, method: 'GET', status: 201 });
    expect(typeof lines[1].duration_ms).toBe('number');
  });

  it("keeps a caller's well-formed request id and replaces a malformed one", async () => {
    const { app } = server();
    expect((await request(app).get('/').set('x-request-id', 'abc-123_X')).headers['x-request-id']).toBe(
      'abc-123_X',
    );
    for (const bad of ['has space', '<script>', 'x'.repeat(101)]) {
      const replaced = (await request(app).get('/').set('x-request-id', bad)).headers['x-request-id'];
      expect(replaced).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('never mixes the context of concurrent requests', async () => {
    const { app, lines } = server();
    const [slow, fast] = await Promise.all([
      request(app).get('/?tenant=slow'),
      request(app).get('/?tenant=fast'),
    ]);
    const handled = lines.filter((l) => l.msg === 'handling');
    expect(handled.find((l) => l.tenant_id === 'slow')?.request_id).toBe(slow.headers['x-request-id']);
    expect(handled.find((l) => l.tenant_id === 'fast')?.request_id).toBe(fast.headers['x-request-id']);
  });
});

describe('trace ids in log lines', () => {
  const manager = new AsyncLocalStorageContextManager();
  beforeAll(() => context.setGlobalContextManager(manager.enable()));
  afterAll(() => {
    manager.disable();
    context.disable();
  });

  const inSpan = (traceFlags: TraceFlags, fn: () => void) => {
    const span = trace.wrapSpanContext({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags,
    });
    context.with(trace.setSpan(context.active(), span), fn);
  };

  it('adds trace_id only for a recorded trace', () => {
    const { log, lines } = capture();
    inSpan(TraceFlags.SAMPLED, () => log.info('sampled'));
    inSpan(TraceFlags.NONE, () => log.info('not sampled'));
    log.info('no span');
    expect(lines.map((l) => l.trace_id)).toEqual(['4bf92f3577b34da6a3ce929d0e0e4736', undefined, undefined]);
  });
});
