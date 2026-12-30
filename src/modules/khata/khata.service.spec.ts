import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';

import { KhataService } from './khata.service';

/** In-memory stand-in for the KhataEntry model; ids compare as strings, like after Mongoose casting. */
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (cond instanceof RegExp) return cond.test(doc[key]);
    return same(doc[key], cond);
  });
}

function fakeKhataModel() {
  const store: Record<string, any>[] = [];
  const seed = (data: Record<string, any>): Record<string, any> => {
    const doc: Record<string, any> = { _id: new Types.ObjectId(), ...data };
    doc.save = jest.fn(async () => doc);
    store.push(doc);
    return doc;
  };
  return {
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
    findOne: jest.fn((filter: Record<string, any>) => ({
      exec: async () => store.find((d) => matches(d, filter)) ?? null,
    })),
    findOneAndUpdate: jest.fn((filter: Record<string, any>, patch: Record<string, any>) => ({
      exec: async () => {
        const doc = store.find((d) => matches(d, filter));
        if (doc) Object.assign(doc, patch);
        return doc ?? null;
      },
    })),
    updateMany: jest.fn((filter: Record<string, any>, patch: Record<string, any>) => ({
      exec: async () => {
        const docs = store.filter((d) => matches(d, filter));
        docs.forEach((d) => Object.assign(d, patch));
        return { modifiedCount: docs.length };
      },
    })),
    deleteOne: jest.fn((filter: Record<string, any>) => ({
      exec: async () => {
        const i = store.findIndex((d) => matches(d, filter));
        if (i >= 0) store.splice(i, 1);
        return { deletedCount: i >= 0 ? 1 : 0 };
      },
    })),
    deleteMany: jest.fn((filter: Record<string, any>) => ({
      exec: async () => {
        const doomed = store.filter((d) => matches(d, filter));
        doomed.forEach((d) => store.splice(store.indexOf(d), 1));
        return { deletedCount: doomed.length };
      },
    })),
  };
}

const USER_A = new Types.ObjectId().toString();
const USER_B = new Types.ObjectId().toString();

function build() {
  const model = fakeKhataModel();
  return { service: new KhataService(model as any, {} as any), model };
}

function seedEntry(
  model: ReturnType<typeof fakeKhataModel>,
  userId: string,
  over: Record<string, any> = {},
) {
  return model.seed({
    userId: new Types.ObjectId(userId),
    personName: 'Ravi',
    amountMinor: 500_00,
    type: 'gave',
    date: '2026-11-01',
    status: 'pending',
    ...over,
  });
}

describe('KhataService', () => {
  describe('create', () => {
    it('stores paise for the caller, defaults to pending, and returns rupees', async () => {
      const { service, model } = build();
      const res = await service.create(USER_A, {
        personName: 'Ravi',
        amount: 250.75,
        type: 'gave',
        date: '2026-11-01',
      } as any);

      const stored = model.create.mock.calls[0][0];
      expect(stored.amountMinor).toBe(25075);
      expect(stored).not.toHaveProperty('amount');
      expect(String(stored.userId)).toBe(USER_A);
      expect(stored.status).toBe('pending');
      expect(res.amount).toBe(250.75);
    });
  });

  describe('findAll', () => {
    it('lists only the caller’s entries, in rupees', async () => {
      const { service, model } = build();
      seedEntry(model, USER_A, { amountMinor: 1_50 });
      seedEntry(model, USER_B);

      const res = await service.findAll(USER_A);
      expect(res).toHaveLength(1);
      expect(res[0].amount).toBe(1.5);
      expect(String(model.find.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('filters by status within the caller’s scope', async () => {
      const { service, model } = build();
      seedEntry(model, USER_A, { status: 'pending' });
      seedEntry(model, USER_A, { status: 'settled' });
      seedEntry(model, USER_B, { status: 'settled' });
      const res = await service.findAll(USER_A, { status: 'settled' });
      expect(res).toHaveLength(1);
      expect(res[0].status).toBe('settled');
    });

    it('caps an explicit limit at 200 and pages', async () => {
      const { service, model } = build();
      for (let i = 0; i < 5; i++) seedEntry(model, USER_A);
      expect(await service.findAll(USER_A, { limit: 2, page: 3 })).toHaveLength(1);
      expect(await service.findAll(USER_A, { limit: 10_000 })).toHaveLength(5);
    });
  });

  describe('update', () => {
    it('converts amount to paise and keeps scope', async () => {
      const { service, model } = build();
      const doc = seedEntry(model, USER_A);
      const res = await service.update(USER_A, String(doc._id), { amount: 10.01, notes: 'n' });

      expect(doc.amountMinor).toBe(1001);
      expect(doc).not.toHaveProperty('amount');
      expect(res).toMatchObject({ amount: 10.01, notes: 'n' });
      expect(String(model.findOneAndUpdate.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('cannot update another user’s entry', async () => {
      const { service, model } = build();
      const theirs = seedEntry(model, USER_B, { amountMinor: 900 });
      await expect(
        service.update(USER_A, String(theirs._id), { amount: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(theirs.amountMinor).toBe(900);
    });
  });

  describe('toggleStatus', () => {
    it('flips pending <-> settled', async () => {
      const { service, model } = build();
      const doc = seedEntry(model, USER_A);
      expect((await service.toggleStatus(USER_A, String(doc._id))).status).toBe('settled');
      expect((await service.toggleStatus(USER_A, String(doc._id))).status).toBe('pending');
    });

    it('cannot toggle another user’s entry', async () => {
      const { service, model } = build();
      const theirs = seedEntry(model, USER_B);
      await expect(service.toggleStatus(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(theirs.status).toBe('pending');
      expect(theirs.save).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes the caller’s entry', async () => {
      const { service, model } = build();
      const doc = seedEntry(model, USER_A);
      await service.remove(USER_A, String(doc._id));
      expect(model.store).toHaveLength(0);
    });

    it('cannot delete another user’s entry', async () => {
      const { service, model } = build();
      const theirs = seedEntry(model, USER_B);
      await expect(service.remove(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(model.store).toHaveLength(1);
    });
  });

  describe('settleAllForPerson', () => {
    it('settles the caller’s entries for that exact name, case-insensitively', async () => {
      const { service, model } = build();
      const a = seedEntry(model, USER_A, { personName: 'Ravi' });
      const b = seedEntry(model, USER_A, { personName: 'RAVI' });
      const other = seedEntry(model, USER_A, { personName: 'Ravi Kumar' });
      const theirs = seedEntry(model, USER_B, { personName: 'Ravi' });

      await service.settleAllForPerson(USER_A, '  ravi ');
      expect([a.status, b.status]).toEqual(['settled', 'settled']);
      expect(other.status).toBe('pending');
      expect(theirs.status).toBe('pending');
    });

    it('treats regex characters in the name literally', async () => {
      const { service, model } = build();
      const dot = seedEntry(model, USER_A, { personName: 'A.B' });
      const lookalike = seedEntry(model, USER_A, { personName: 'AxB' });
      const anything = seedEntry(model, USER_A, { personName: 'Zed' });

      await service.settleAllForPerson(USER_A, 'A.B');
      await service.settleAllForPerson(USER_A, '.*');
      expect(dot.status).toBe('settled');
      expect(lookalike.status).toBe('pending');
      expect(anything.status).toBe('pending');
    });
  });

  describe('deleteAllForUser', () => {
    it('removes only the caller’s entries', async () => {
      const { service, model } = build();
      seedEntry(model, USER_A);
      seedEntry(model, USER_A);
      seedEntry(model, USER_B);
      await service.deleteAllForUser(USER_A);
      expect(model.store).toHaveLength(1);
      expect(String(model.store[0].userId)).toBe(USER_B);
    });
  });
});
