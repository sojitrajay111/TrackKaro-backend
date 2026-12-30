import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Types } from 'mongoose';

import { TransactionsService } from './transactions.service';

/**
 * A small in-memory stand-in for the Transaction model. It filters the way MongoDB would after
 * Mongoose casting (ids compared as strings), so "another user's id never matches" is tested by
 * behaviour, not only by inspecting the filter.
 */
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const actual = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
      if ('$regex' in cond) return new RegExp(cond.$regex).test(actual);
      if ('$in' in cond) return cond.$in.some((v: unknown) => same(v, actual));
      if ('$gte' in cond || '$lte' in cond) {
        return (
          (cond.$gte === undefined || actual >= cond.$gte) &&
          (cond.$lte === undefined || actual <= cond.$lte)
        );
      }
      throw new Error(`fake model: unsupported condition on ${key}`);
    }
    return same(actual, cond);
  });
}

function fakeTransactionModel() {
  const store: Record<string, any>[] = [];

  const hydrate = (data: Record<string, any>) => {
    const doc: Record<string, any> = {
      _id: new Types.ObjectId(),
      ...data,
    };
    doc.save = jest.fn(async () => doc);
    doc.deleteOne = jest.fn(async () => {
      store.splice(store.indexOf(doc), 1);
    });
    return doc;
  };

  const seed = (data: Record<string, any>): Record<string, any> => {
    const doc = hydrate(data);
    store.push(doc);
    return doc;
  };

  const model = {
    store,
    seed,
    create: jest.fn(async (data: Record<string, any>) => seed(data)),
    find: jest.fn((filter: Record<string, any>) => {
      let skip = 0;
      let limit = Infinity;
      const chain = {
        sort: () => chain,
        skip: (n: number) => ((skip = n), chain),
        limit: (n: number) => ((limit = n), chain),
        exec: async () => store.filter((d) => matches(d, filter)).slice(skip, skip + limit),
      };
      return chain;
    }),
    countDocuments: jest.fn((filter: Record<string, any>) => ({
      exec: async () => store.filter((d) => matches(d, filter)).length,
    })),
    findOne: jest.fn((filter: Record<string, any>) => ({
      exec: async () => store.find((d) => matches(d, filter)) ?? null,
    })),
    updateOne: jest.fn((filter: Record<string, any>, update: Record<string, any>) => ({
      exec: async () => {
        const doc = store.find((d) => matches(d, filter));
        if (doc) Object.assign(doc, update);
        return { modifiedCount: doc ? 1 : 0 };
      },
    })),
    deleteMany: jest.fn((filter: Record<string, any>) => ({
      exec: async () => {
        const doomed = store.filter((d) => matches(d, filter));
        for (const d of doomed) store.splice(store.indexOf(d), 1);
        return { deletedCount: doomed.length };
      },
    })),
    aggregate: jest.fn((pipeline: Record<string, any>[]) => ({
      exec: async () => {
        const match = pipeline.find((s) => s.$match)!.$match;
        const group = pipeline.find((s) => s.$group)!.$group;
        const keyField = String(group._id).slice(1);
        const rows = new Map<string, { _id: string; totalMinor: number; count: number }>();
        for (const d of store.filter((x) => matches(x, match))) {
          const row = rows.get(d[keyField]) ?? { _id: d[keyField], totalMinor: 0, count: 0 };
          row.totalMinor += d.amountMinor;
          row.count += 1;
          rows.set(d[keyField], row);
        }
        return [...rows.values()];
      },
    })),
  };
  return model;
}

const USER_A = new Types.ObjectId().toString();
const USER_B = new Types.ObjectId().toString();

function build() {
  const model = fakeTransactionModel();
  const budgets = { checkThreshold: jest.fn().mockResolvedValue(undefined) };
  const service = new TransactionsService(model as any, budgets as any);
  return { service, model, budgets };
}

const baseDto = {
  title: 'Lunch',
  merchant: 'Cafe',
  amount: 123.45,
  type: 'expense' as const,
  category: 'Food' as any,
  date: '2026-11-03',
  paymentMethod: 'UPI' as const,
};

function seedTx(
  model: ReturnType<typeof fakeTransactionModel>,
  userId: string,
  over: Record<string, any> = {},
) {
  return model.seed({
    userId: new Types.ObjectId(userId),
    title: 'T',
    merchant: 'M',
    amountMinor: 100_00,
    type: 'expense',
    category: 'Food',
    date: '2026-11-01',
    paymentMethod: 'UPI',
    ...over,
  });
}

describe('TransactionsService', () => {
  describe('create', () => {
    it('stores paise owned by the caller and returns rupees', async () => {
      const { service, model } = build();
      const tx = await service.create(USER_A, baseDto);

      const stored = model.create.mock.calls[0][0];
      expect(stored.amountMinor).toBe(12345);
      expect(Number.isInteger(stored.amountMinor)).toBe(true);
      expect(stored).not.toHaveProperty('amount');
      expect(stored.userId).toBeInstanceOf(Types.ObjectId);
      expect(String(stored.userId)).toBe(USER_A);
      expect(tx.amount).toBe(123.45);
      expect(tx.scope).toBe('Personal');
    });

    it('rounds float rupees to the nearest paisa (0.1 + 0.2)', async () => {
      const { service, model } = build();
      await service.create(USER_A, { ...baseDto, amount: 0.1 + 0.2 });
      expect(model.create.mock.calls[0][0].amountMinor).toBe(30);
    });

    it('checks the budget threshold for expenses only, after saving', async () => {
      const { service, model, budgets } = build();
      budgets.checkThreshold.mockImplementationOnce(async () => {
        expect(model.store).toHaveLength(1); // already saved, so it's counted exactly once
      });
      await service.create(USER_A, baseDto);
      expect(model.store).toHaveLength(1);
      expect(budgets.checkThreshold).toHaveBeenCalledWith(USER_A, 'Food');

      budgets.checkThreshold.mockClear();
      await service.create(USER_A, { ...baseDto, type: 'income' });
      expect(budgets.checkThreshold).not.toHaveBeenCalled();
    });

    it('does not fail when the background budget check rejects', async () => {
      const { service, budgets } = build();
      budgets.checkThreshold.mockRejectedValueOnce(new Error('boom'));
      await expect(service.create(USER_A, baseDto)).resolves.toMatchObject({ amount: 123.45 });
    });

    it('requires a user id', async () => {
      const { service, model } = build();
      await expect(service.create('', baseDto)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(model.create).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    it('returns only the caller’s transactions, in rupees, with a scoped count', async () => {
      const { service, model } = build();
      seedTx(model, USER_A, { amountMinor: 250_50 });
      seedTx(model, USER_B, { amountMinor: 999_00 });

      const res = await service.findAll(USER_A, { page: 1, limit: 50 });
      expect(res.total).toBe(1);
      expect(res.items).toHaveLength(1);
      expect(res.items[0].amount).toBe(250.5);

      const filter = model.find.mock.calls[0][0];
      expect(String(filter.userId)).toBe(USER_A);
      expect(String(model.countDocuments.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('applies category/type/date filters on top of the user scope', async () => {
      const { service, model } = build();
      seedTx(model, USER_A, { category: 'Food', date: '2026-11-05' });
      seedTx(model, USER_A, { category: 'Travel', date: '2026-11-05' });
      seedTx(model, USER_A, { category: 'Food', date: '2026-12-05' });
      seedTx(model, USER_B, { category: 'Food', date: '2026-11-05' });

      const res = await service.findAll(USER_A, {
        page: 1,
        limit: 50,
        category: 'Food' as any,
        from: '2026-11-01',
        to: '2026-11-30',
      });
      expect(res.total).toBe(1);
      expect(String(model.find.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('paginates', async () => {
      const { service, model } = build();
      for (let i = 0; i < 5; i++) seedTx(model, USER_A);
      const res = await service.findAll(USER_A, { page: 2, limit: 2 });
      expect(res).toMatchObject({ total: 5, page: 2, limit: 2 });
      expect(res.items).toHaveLength(2);
    });

    it('requires a user id', async () => {
      const { service } = build();
      await expect(service.findAll('', { page: 1, limit: 50 })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe('findOne', () => {
    it('returns the caller’s transaction and hides another user’s as NotFound', async () => {
      const { service, model } = build();
      const mine = seedTx(model, USER_A, { amountMinor: 1 });
      const theirs = seedTx(model, USER_B);

      await expect(service.findOne(USER_A, String(mine._id))).resolves.toMatchObject({
        amount: 0.01,
      });
      await expect(service.findOne(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('update', () => {
    it('converts a new amount to paise and never stores a rupee `amount`', async () => {
      const { service, model } = build();
      const doc = seedTx(model, USER_A);

      const res = await service.update(USER_A, String(doc._id), { amount: 49.99, title: 'New' });
      expect(doc.amountMinor).toBe(4999);
      expect(doc).not.toHaveProperty('amount');
      expect(doc.title).toBe('New');
      expect(doc.save).toHaveBeenCalled();
      expect(res.amount).toBe(49.99);
    });

    it('leaves the amount untouched when not provided', async () => {
      const { service, model } = build();
      const doc = seedTx(model, USER_A, { amountMinor: 777 });
      await service.update(USER_A, String(doc._id), { title: 'Renamed' });
      expect(doc.amountMinor).toBe(777);
    });

    it('cannot touch another user’s transaction', async () => {
      const { service, model } = build();
      const theirs = seedTx(model, USER_B, { title: 'Theirs', amountMinor: 500 });

      await expect(
        service.update(USER_A, String(theirs._id), { title: 'Hacked', amount: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(theirs.title).toBe('Theirs');
      expect(theirs.amountMinor).toBe(500);
      expect(theirs.save).not.toHaveBeenCalled();
    });

    it('requires a user id', async () => {
      const { service } = build();
      await expect(
        service.update('', new Types.ObjectId().toString(), {}),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('remove', () => {
    it('deletes the caller’s transaction', async () => {
      const { service, model } = build();
      const doc = seedTx(model, USER_A);
      await service.remove(USER_A, String(doc._id));
      expect(model.store).toHaveLength(0);
    });

    it('cannot delete another user’s transaction', async () => {
      const { service, model } = build();
      const theirs = seedTx(model, USER_B);
      await expect(service.remove(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(theirs.deleteOne).not.toHaveBeenCalled();
      expect(model.store).toHaveLength(1);
    });

    it('requires a user id', async () => {
      const { service } = build();
      await expect(service.remove('', new Types.ObjectId().toString())).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe('categoryTotals', () => {
    it('sums paise per category for the caller only and returns rupees', async () => {
      const { service, model } = build();
      seedTx(model, USER_A, { category: 'Food', amountMinor: 10_10 });
      seedTx(model, USER_A, { category: 'Food', amountMinor: 20_20 });
      seedTx(model, USER_A, { category: 'Travel', amountMinor: 5_00 });
      seedTx(model, USER_A, { category: 'Salary', type: 'income', amountMinor: 1_000_00 });
      seedTx(model, USER_B, { category: 'Food', amountMinor: 9_999_00 });

      const rows = await service.categoryTotals(USER_A, { type: 'expense' });
      const byCat = Object.fromEntries(rows.map((r) => [r.category, r]));
      expect(byCat.Food).toEqual({ category: 'Food', total: 30.3, count: 2 });
      expect(byCat.Travel).toEqual({ category: 'Travel', total: 5, count: 1 });
      expect(byCat.Salary).toBeUndefined();

      const [pipeline] = model.aggregate.mock.calls[0];
      const match = pipeline[0].$match;
      expect(match.userId).toBeInstanceOf(Types.ObjectId);
      expect(String(match.userId)).toBe(USER_A);
      expect(pipeline[1].$group.totalMinor).toEqual({ $sum: '$amountMinor' });
    });

    it('filters by month prefix and category', async () => {
      const { service, model } = build();
      seedTx(model, USER_A, { date: '2026-11-30', amountMinor: 100 });
      seedTx(model, USER_A, { date: '2026-12-01', amountMinor: 200 });
      seedTx(model, USER_A, { date: '2026-11-15', category: 'Travel', amountMinor: 400 });

      const rows = await service.categoryTotals(USER_A, {
        type: 'expense',
        month: '2026-11',
        category: 'Food',
      });
      expect(rows).toEqual([{ category: 'Food', total: 1, count: 1 }]);
    });

    it('strips regex metacharacters from the month', async () => {
      const { service, model } = build();
      await service.categoryTotals(USER_A, { type: 'expense', month: '.*' });
      const match = model.aggregate.mock.calls[0][0][0].$match;
      expect(match.date).toEqual({ $regex: '^' });

      await service.categoryTotals(USER_A, { type: 'expense', month: '2026-1(1|2)' });
      expect(model.aggregate.mock.calls[1][0][0].$match.date).toEqual({ $regex: '^2026-112' });
    });
  });

  describe('typeTotals', () => {
    it('returns income and expense in rupees for the caller only', async () => {
      const { service, model } = build();
      seedTx(model, USER_A, { type: 'income', amountMinor: 50_000_00 });
      seedTx(model, USER_A, { type: 'expense', amountMinor: 1_234_56 });
      seedTx(model, USER_A, { type: 'expense', amountMinor: 44 });
      seedTx(model, USER_B, { type: 'income', amountMinor: 1_00 });

      await expect(service.typeTotals(USER_A)).resolves.toEqual({
        income: 50_000,
        expense: 1235,
      });
      const match = model.aggregate.mock.calls[0][0][0].$match;
      expect(String(match.userId)).toBe(USER_A);
    });

    it('returns zeros when the user has nothing', async () => {
      const { service, model } = build();
      seedTx(model, USER_B, { type: 'income', amountMinor: 1_00 });
      await expect(service.typeTotals(USER_A)).resolves.toEqual({ income: 0, expense: 0 });
    });
  });

  describe('group share helpers', () => {
    it('syncGroupShare stores the new amount in paise', async () => {
      const { service, model } = build();
      const doc = seedTx(model, USER_A, { amountMinor: 300_00 });
      await service.syncGroupShare(String(doc._id), {
        amount: 199.99,
        title: 'Dinner',
        date: '2026-11-09',
      });
      expect(doc).toMatchObject({ amountMinor: 19999, title: 'Dinner', date: '2026-11-09' });
    });

    it('syncGroupShare ignores an invalid id', async () => {
      const { service, model } = build();
      await service.syncGroupShare('not-an-id', { amount: 1, title: 'x', date: 'y' });
      expect(model.updateOne).not.toHaveBeenCalled();
    });

    it('removeGroupShares drops invalid ids and skips the query when none remain', async () => {
      const { service, model } = build();
      await service.removeGroupShares(['nope', '']);
      expect(model.deleteMany).not.toHaveBeenCalled();

      const doc = seedTx(model, USER_A);
      await service.removeGroupShares(['nope', String(doc._id)]);
      expect(model.store).toHaveLength(0);
    });
  });

  describe('deleteAllForUser', () => {
    it('removes every transaction of the user and nobody else’s', async () => {
      const { service, model } = build();
      seedTx(model, USER_A);
      seedTx(model, USER_A);
      seedTx(model, USER_B);
      await service.deleteAllForUser(USER_A);
      expect(model.store).toHaveLength(1);
      expect(String(model.store[0].userId)).toBe(USER_B);
    });

    it('requires a user id', async () => {
      const { service, model } = build();
      await expect(service.deleteAllForUser('')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(model.deleteMany).not.toHaveBeenCalled();
    });
  });
});
