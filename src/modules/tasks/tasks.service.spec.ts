import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';

import { TasksService } from './tasks.service';

/** In-memory stand-in for the PlannerTask model; ids compare as strings, like after Mongoose casting. */
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && ('$gte' in cond || '$lte' in cond)) {
      return doc[key] >= cond.$gte && doc[key] <= cond.$lte;
    }
    return same(doc[key], cond);
  });
}

function fakeTaskModel() {
  const store: Record<string, any>[] = [];
  const seed = (data: Record<string, any>): Record<string, any> => {
    const doc: Record<string, any> = { _id: new Types.ObjectId(), ...data };
    store.push(doc);
    return doc;
  };
  return {
    store,
    seed,
    create: jest.fn(async (data: Record<string, any>) => seed(data)),
    find: jest.fn((filter: Record<string, any>) => {
      const chain = {
        sort: () => chain,
        exec: async () => store.filter((d) => matches(d, filter)),
      };
      return chain;
    }),
    findOne: jest.fn((filter: Record<string, any>) => ({
      exec: async () => store.find((d) => matches(d, filter)) ?? null,
    })),
    findOneAndUpdate: jest.fn((filter: Record<string, any>, patch: Record<string, any>) => ({
      exec: async () => {
        const doc = store.find((d) => matches(d, filter));
        if (doc) {
          Object.assign(doc, patch.$set ?? {});
          for (const key of Object.keys(patch.$unset ?? {})) delete doc[key];
        }
        return doc ?? null;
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
  const model = fakeTaskModel();
  return { service: new TasksService(model as any), model };
}

function seedTask(
  model: ReturnType<typeof fakeTaskModel>,
  userId: string,
  over: Record<string, any> = {},
) {
  return model.seed({
    userId: new Types.ObjectId(userId),
    title: 'Pay rent',
    dueDate: '2026-12-01',
    status: 'todo',
    priority: 'medium',
    scope: 'personal',
    ...over,
  });
}

describe('TasksService', () => {
  describe('create', () => {
    it('trims, keeps only the date part, applies defaults and owns the task', async () => {
      const { service, model } = build();
      const task = await service.create(USER_A, {
        title: '  Call bank  ',
        dueDate: '2026-12-20T18:30:00.000Z',
        notes: '  re: card ',
      });

      const stored = model.create.mock.calls[0][0];
      expect(String(stored.userId)).toBe(USER_A);
      expect(stored).toMatchObject({
        title: 'Call bank',
        dueDate: '2026-12-20',
        notes: 're: card',
        priority: 'medium',
        scope: 'personal',
        status: 'todo',
      });
      expect(task.id).toBe(String(model.store[0]._id));
    });
  });

  describe('findInRange', () => {
    it('returns only the caller’s tasks inside the range', async () => {
      const { service, model } = build();
      seedTask(model, USER_A, { dueDate: '2026-12-01' });
      seedTask(model, USER_A, { dueDate: '2026-12-31' });
      seedTask(model, USER_A, { dueDate: '2027-01-01' });
      seedTask(model, USER_B, { dueDate: '2026-12-10' });

      const res = await service.findInRange(USER_A, '2026-12-01', '2026-12-31');
      expect(res.map((t) => t.dueDate)).toEqual(['2026-12-01', '2026-12-31']);
      expect(String(model.find.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('maps a missing scope to personal and a null dueTime to undefined', async () => {
      const { service, model } = build();
      seedTask(model, USER_A, { scope: undefined, dueTime: null });
      const [task] = await service.findInRange(USER_A, '2026-01-01', '2026-12-31');
      expect(task.scope).toBe('personal');
      expect(task.dueTime).toBeUndefined();
    });
  });

  describe('update', () => {
    it('normalises fields', async () => {
      const { service, model } = build();
      const doc = seedTask(model, USER_A, { notes: 'old', dueTime: '09:00' });
      await service.update(USER_A, String(doc._id), {
        title: ' New ',
        dueDate: '2026-12-05T10:00:00Z',
        notes: '   ',
        dueTime: null,
      });
      expect(doc).toMatchObject({ title: 'New', dueDate: '2026-12-05', dueTime: null });
      // Blank notes are cleared with $unset (Mongoose would drop a plain `notes: undefined`).
      const [, patch] = model.findOneAndUpdate.mock.calls[0] as unknown as [unknown, any];
      expect(patch.$unset).toEqual({ notes: 1 });
      expect(doc.notes).toBeUndefined();
    });

    it('stamps completedAt when moving to done and clears it when reopened', async () => {
      const { service, model } = build();
      const doc = seedTask(model, USER_A);

      await service.update(USER_A, String(doc._id), { status: 'done' });
      expect(doc.completedAt).toBeInstanceOf(Date);

      await service.update(USER_A, String(doc._id), { status: 'todo' });
      const [, patch] = model.findOneAndUpdate.mock.calls[1] as unknown as [unknown, any];
      expect(patch.$unset).toEqual({ completedAt: 1 });
      expect(doc.completedAt).toBeUndefined();
    });

    it('does not restamp completedAt when the status is unchanged', async () => {
      const { service, model } = build();
      const done = new Date('2026-01-01');
      const doc = seedTask(model, USER_A, { status: 'done', completedAt: done });
      await service.update(USER_A, String(doc._id), { status: 'done' });
      expect(doc.completedAt).toBe(done);
    });

    it('cannot update another user’s task (and does not read it either)', async () => {
      const { service, model } = build();
      const theirs = seedTask(model, USER_B, { title: 'Theirs' });

      await expect(
        service.update(USER_A, String(theirs._id), { title: 'Hacked', status: 'done' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(theirs.title).toBe('Theirs');
      expect(theirs.status).toBe('todo');
      for (const [filter] of [
        ...model.findOne.mock.calls,
        ...model.findOneAndUpdate.mock.calls,
      ]) {
        expect(String(filter.userId)).toBe(USER_A);
      }
    });
  });

  describe('remove', () => {
    it('deletes the caller’s task', async () => {
      const { service, model } = build();
      const doc = seedTask(model, USER_A);
      await service.remove(USER_A, String(doc._id));
      expect(model.store).toHaveLength(0);
    });

    it('cannot delete another user’s task', async () => {
      const { service, model } = build();
      const theirs = seedTask(model, USER_B);
      await expect(service.remove(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(model.store).toHaveLength(1);
    });
  });

  describe('deleteAllForUser', () => {
    it('removes only the caller’s tasks', async () => {
      const { service, model } = build();
      seedTask(model, USER_A);
      seedTask(model, USER_B);
      await service.deleteAllForUser(USER_A);
      expect(model.store).toHaveLength(1);
      expect(String(model.store[0].userId)).toBe(USER_B);
    });
  });
});
