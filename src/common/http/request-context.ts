import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

/** Header carrying the request id, both inbound (from a proxy) and on every response. */
export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

type RequestWithId = Request & { requestId?: string; user?: { userId?: string } };

/** The id `requestContext` gave this request, for logs and error envelopes. */
export function getRequestId(req: Request): string | undefined {
  return (req as RequestWithId).requestId;
}

/**
 * Gives every request an id (reusing a well-formed `X-Request-Id` or Vercel's `x-vercel-id`),
 * echoes it on the response, and writes one JSON log line when the response finishes:
 * method, path (no query string, which can hold search terms), status, duration and user id.
 * Request bodies are never logged.
 */
export function requestContext(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.header(REQUEST_ID_HEADER) ?? req.header('x-vercel-id');
  const requestId = inbound && SAFE_ID.test(inbound) ? inbound : randomUUID();
  (req as RequestWithId).requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);

  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const user = (req as RequestWithId).user;
    const line = {
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      msg: 'request',
      requestId,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: res.statusCode,
      ms: Number((process.hrtime.bigint() - startedAt) / 1_000_000n),
      userId: user?.userId,
    };
    // One line of JSON per request: searchable in Vercel's log viewer.
    console.log(JSON.stringify(line));
  });
  next();
}
