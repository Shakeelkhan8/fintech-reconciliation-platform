import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { currentTraceId } from './logging.js';

const CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable',
  429: 'rate_limited',
  503: 'unavailable',
};

/** One error shape for every response: { error: { code, message, details?, request_id, trace_id? } }. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    request_id: string | null;
    trace_id?: string;
  };
}

/**
 * Every error leaves in the documented shape. Extra fields an HttpException carries (row errors,
 * conflicting orders) become details. Anything unexpected is a 500 with no internals in the body,
 * logged with the same request and trace ids, so a caller's report leads to the log line.
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, message, details } = describe(err);
    if (status >= 500) {
      this.logger.error({
        msg: 'request failed',
        status,
        error: (err as Error)?.message,
        stack: (err as Error)?.stack,
      });
    }
    const traceId = currentTraceId();
    const body: ErrorBody = {
      error: {
        code: CODES[status] ?? (status >= 500 ? 'internal_error' : 'error'),
        message,
        ...(details && { details }),
        request_id: (res.getHeader('x-request-id') as string | undefined) ?? null,
        ...(traceId && { trace_id: traceId }),
      },
    };
    res.status(status).json(body);
  }
}

function describe(err: unknown): { status: number; message: string; details?: Record<string, unknown> } {
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const body = err.getResponse();
    if (typeof body === 'string') return { status, message: body };
    const { message, error: _name, statusCode: _status, ...rest } = body as Record<string, unknown>;
    return {
      status,
      message: Array.isArray(message)
        ? message.join('; ')
        : typeof message === 'string'
          ? message
          : err.message,
      ...(Object.keys(rest).length > 0 && { details: rest }),
    };
  }
  // http-errors from Express middleware (a malformed JSON body, a body over the limit): their
  // message is meant for the client only when `expose` is set.
  const e = err as { status?: unknown; expose?: unknown; message?: unknown };
  if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500 && e.expose === true) {
    return { status: e.status, message: String(e.message) };
  }
  return { status: 500, message: 'internal error' };
}
