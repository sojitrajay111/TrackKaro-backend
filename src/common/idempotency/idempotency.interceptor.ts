import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { from, Observable, of } from 'rxjs';
import { catchError, mergeMap } from 'rxjs/operators';

import { IdempotencyRecord, IdempotencyRecordDocument } from './idempotency-record.schema';

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
/** A 'pending' claim older than this is treated as abandoned. Well above any request's run time. */
export const STALE_PENDING_MS = 2 * 60 * 1000;

function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: number })?.code === 11000;
}

/**
 * Makes signed-in writes safe to retry. A write sent with `Idempotency-Key: <key>`:
 * - first time: runs, and its response is stored under (user, key);
 * - again with the same key: gets the stored response; nothing runs twice;
 * - again while the first is still running: 409, so the client retries a little later;
 * - same key on a different route: 422 (a client bug, not a retry).
 * If the write fails, the key is released so a later retry can run it.
 * Requests without the header behave exactly as before.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    @InjectModel(IdempotencyRecord.name)
    private readonly recordModel: Model<IdempotencyRecordDocument>,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const header: unknown = req.headers?.['idempotency-key'];
    const userId: string | undefined = req.user?.userId;
    const method = String(req.method ?? '').toUpperCase();

    if (
      !WRITE_METHODS.has(method) ||
      typeof header !== 'string' ||
      !KEY_PATTERN.test(header) ||
      !userId ||
      !Types.ObjectId.isValid(userId)
    ) {
      return next.handle();
    }

    const filter = { userId: new Types.ObjectId(userId), key: header };
    const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];

    return from(this.claim(filter, method, path)).pipe(
      mergeMap((claim) => {
        if (claim.replay) return of(claim.response);
        return next.handle().pipe(
          mergeMap((body) =>
            from(
              this.recordModel
                .updateOne(filter, { $set: { state: 'done', response: body ?? null } })
                .exec()
                .then(() => body),
            ),
          ),
          catchError((err) =>
            from(this.recordModel.deleteOne(filter).exec()).pipe(
              mergeMap(() => {
                throw err;
              }),
            ),
          ),
        );
      }),
    );
  }

  private async claim(
    filter: { userId: Types.ObjectId; key: string },
    method: string,
    path: string,
  ): Promise<{ replay: true; response: unknown } | { replay: false }> {
    try {
      await this.recordModel.create({ ...filter, method, path, state: 'pending' });
      return { replay: false };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    const existing = await this.recordModel.findOne(filter).lean().exec();
    if (!existing) {
      // Released between our insert and read (the first attempt failed): run it now.
      return this.claim(filter, method, path);
    }
    if (existing.method !== method || existing.path !== path) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used for another request',
      );
    }
    if (existing.state !== 'done') {
      // A claim this old belongs to a request that died mid-write (e.g. a killed serverless
      // instance): take it over atomically instead of answering 409 forever.
      const staleBefore = new Date(Date.now() - STALE_PENDING_MS);
      const takenOver = await this.recordModel
        .updateOne(
          { ...filter, state: 'pending', updatedAt: { $lt: staleBefore } },
          { $set: { updatedAt: new Date() } },
          { timestamps: false },
        )
        .exec();
      if (takenOver.modifiedCount === 1) return { replay: false };
      throw new ConflictException('This request is still being processed');
    }
    return { replay: true, response: existing.response ?? null };
  }
}
