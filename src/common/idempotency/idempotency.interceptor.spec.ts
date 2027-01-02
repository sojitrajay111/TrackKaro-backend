import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Types } from 'mongoose';
import { firstValueFrom, of, throwError } from 'rxjs';

import { IdempotencyInterceptor } from './idempotency.interceptor';

const USER_ID = new Types.ObjectId().toHexString();

type Rec = {
  userId: Types.ObjectId;
  key: string;
  method: string;
  path: string;
  state: 'pending' | 'done';
  response?: unknown;
  updatedAt: Date;
};

/** Tiny in-memory stand-in for the Mongoose model, enforcing the unique (userId, key) index. */
function fakeModel() {
  const rows: Rec[] = [];
  const find = (f: { userId: Types.ObjectId; key: string }) =>
    rows.find((r) => r.userId.equals(f.userId) && r.key === f.key);
  const exec = <T>(v: T) => ({
    exec: () => Promise.resolve(v),
    lean: () => ({ exec: () => Promise.resolve(v) }),
  });
  return {
    rows,
    create: jest.fn(async (doc: Omit<Rec, 'updatedAt'>) => {
      if (find(doc)) throw Object.assign(new Error('dup'), { code: 11000 });
      rows.push({ ...doc, updatedAt: new Date() });
    }),
    findOne: jest.fn((f) => exec(find(f) ?? null)),
    updateOne: jest.fn((f, update) => {
      const row = find(f);
      let modifiedCount = 0;
      if (
        row &&
        (!f.state || row.state === f.state) &&
        (!f.updatedAt || row.updatedAt < f.updatedAt.$lt)
      ) {
        Object.assign(row, update.$set);
        modifiedCount = 1;
      }
      return exec({ modifiedCount });
    }),
    deleteOne: jest.fn((f) => {
      const i = rows.findIndex((r) => r === find(f));
      if (i >= 0) rows.splice(i, 1);
      return exec({});
    }),
  };
}

function ctx(headers: Record<string, string> = {}, method = 'POST', url = '/transactions') {
  const req = { headers, method, originalUrl: url, user: { userId: USER_ID } };
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
}

describe('IdempotencyInterceptor', () => {
  let model: ReturnType<typeof fakeModel>;
  let interceptor: IdempotencyInterceptor;

  beforeEach(() => {
    model = fakeModel();
    interceptor = new IdempotencyInterceptor(model as never);
  });

  const run = (c: ReturnType<typeof ctx>, handler = jest.fn(() => of({ id: 'tx1' }))) =>
    firstValueFrom(interceptor.intercept(c, { handle: handler }) as never).then((body) => ({
      body,
      handler,
    }));

  it('passes requests without the header straight through', async () => {
    const { body, handler } = await run(ctx());
    expect(body).toEqual({ id: 'tx1' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('runs a keyed write once and replays the stored response on a repeat', async () => {
    const first = await run(ctx({ 'idempotency-key': 'q1' }));
    const second = await run(
      ctx({ 'idempotency-key': 'q1' }),
      jest.fn(() => of({ id: 'tx2' })),
    );
    expect(first.body).toEqual({ id: 'tx1' });
    expect(second.body).toEqual({ id: 'tx1' });
    expect(second.handler).not.toHaveBeenCalled();
  });

  it('answers 409 while the first request is still running', async () => {
    model.rows.push({
      userId: new Types.ObjectId(USER_ID),
      key: 'q1',
      method: 'POST',
      path: '/transactions',
      state: 'pending',
      updatedAt: new Date(),
    });
    await expect(run(ctx({ 'idempotency-key': 'q1' }))).rejects.toBeInstanceOf(ConflictException);
  });

  it('takes over an abandoned pending claim', async () => {
    model.rows.push({
      userId: new Types.ObjectId(USER_ID),
      key: 'q1',
      method: 'POST',
      path: '/transactions',
      state: 'pending',
      updatedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    const { body, handler } = await run(ctx({ 'idempotency-key': 'q1' }));
    expect(body).toEqual({ id: 'tx1' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(model.rows[0].state).toBe('done');
  });

  it('rejects a key reused on a different route', async () => {
    await run(ctx({ 'idempotency-key': 'q1' }));
    await expect(
      run(ctx({ 'idempotency-key': 'q1' }, 'DELETE', '/transactions/x')),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('releases the key when the write fails, so a retry runs it', async () => {
    const boom = new Error('db down');
    await expect(
      run(
        ctx({ 'idempotency-key': 'q1' }),
        jest.fn(() => throwError(() => boom)),
      ),
    ).rejects.toBe(boom);
    expect(model.rows).toHaveLength(0);
    const retry = await run(ctx({ 'idempotency-key': 'q1' }));
    expect(retry.handler).toHaveBeenCalledTimes(1);
  });
});
