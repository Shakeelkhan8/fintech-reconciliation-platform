import type { LoggerService } from '@nestjs/common';
import { trace, TraceFlags } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { pino, type DestinationStream, type Logger } from 'pino';

/** Added to every line logged inside a request or a job. */
export interface LogContext {
  request_id?: string;
  tenant_id?: string;
  job_id?: string;
  queue?: string;
}

export const logContext = new AsyncLocalStorage<LogContext>();

/** Only a recorded trace: an unsampled id would point at nothing in the backend. */
export function currentTraceId(): string | undefined {
  const span = trace.getActiveSpan()?.spanContext();
  return span && span.traceFlags & TraceFlags.SAMPLED ? span.traceId : undefined;
}

export function createLogger(destination?: DestinationStream): Logger {
  return pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      base: { service: process.env.OTEL_SERVICE_NAME ?? 'recon' },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      mixin() {
        const traceId = currentTraceId();
        return { ...logContext.getStore(), ...(traceId && { trace_id: traceId }) };
      },
    },
    destination ?? pino.destination({ dest: 1, sync: true }),
  );
}

/** One JSON line per log call, on stdout. */
export const logger = createLogger();

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** Routes Nest's Logger calls to pino. An object message becomes fields; its msg is the text. */
export class NestLogger implements LoggerService {
  constructor(private readonly pinoLogger: Logger = logger) {}

  log(message: unknown, ...params: unknown[]) {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]) {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]) {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]) {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]) {
    this.write('trace', message, params);
  }
  fatal(message: unknown, ...params: unknown[]) {
    this.write('fatal', message, params);
  }

  // Nest passes the logger's context name last, and error() may pass a stack before it.
  private write(level: Level, message: unknown, params: unknown[]) {
    const rest = [...params];
    const last = rest.at(-1);
    const context = typeof last === 'string' && !isStack(last) ? (rest.pop() as string) : undefined;
    const stack = typeof rest[0] === 'string' && isStack(rest[0]) ? rest[0] : undefined;
    const base = { ...(context && { context }), ...(stack && { stack }) };

    if (message instanceof Error) {
      this.pinoLogger[level]({ ...base, err: message }, message.message);
    } else if (message !== null && typeof message === 'object') {
      const { msg, ...fields } = message as Record<string, unknown>;
      this.pinoLogger[level]({ ...base, ...fields }, typeof msg === 'string' ? msg : '');
    } else {
      this.pinoLogger[level](base, String(message));
    }
  }
}

const isStack = (s: string) => s.includes('\n    at ');

const REQUEST_ID = /^[\w-]{1,100}$/;

/**
 * Gives each request an id (a well-formed x-request-id from the caller, else a new one),
 * returns it in the response, and writes one access line when the response finishes.
 * ApiKeyGuard adds the tenant to the same context.
 */
export function requestLogging(log: Logger = logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const given = req.headers['x-request-id'];
    const context: LogContext = {
      request_id: typeof given === 'string' && REQUEST_ID.test(given) ? given : randomUUID(),
    };
    res.setHeader('x-request-id', context.request_id!);
    const started = performance.now();
    res.on('finish', () => {
      log.info(
        {
          ...context,
          method: req.method,
          route: (req.route as { path?: string } | undefined)?.path ?? null,
          status: res.statusCode,
          duration_ms: Math.round(performance.now() - started),
        },
        'request',
      );
    });
    logContext.run(context, next);
  };
}

/** Runs a job with its id on every line it logs. */
export function inJobContext<T>(job: { id?: string; queueName: string }, fn: () => Promise<T>): Promise<T> {
  return logContext.run({ job_id: job.id, queue: job.queueName }, fn);
}
