import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';

import { SubscriptionsService } from './subscriptions.service';

/** In-memory stand-in for the Subscription model; ids compare as strings, like after Mongoose casting. */
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);
const matches = (doc: Record<string, any>, filter: Record<string, any>) =>
  Object.entries(filter).every(([key, cond]) => same(doc[key], cond));

function fakeSubscriptionModel() {
  const store: Record<string, any>[] = [];
  const seed = (data: Record<string, any>): Record<string, any> => {
    const doc: Record<string, any> = {
      _id: new Types.ObjectId(),
      createdAt: new Date(),
      ...data,
    };
    store.push(doc);
    return doc;
  };
  return {
    store,
    seed,
    create: jest.fn(async (data: Record<string, any>) => seed(data)),
    find: jest.fn((filter: Record<string, any>) => {
      const exec = async () => store.filter((d) => matches(d, filter));
      return { sort: () => ({ exec }), exec };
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
const DAY = 24 * 60 * 60 * 1000;

function build() {
  const model = fakeSubscriptionModel();
  return { service: new SubscriptionsService(model as any), model };
}

function seedSub(
  model: ReturnType<typeof fakeSubscriptionModel>,
  userId: string,
  over: Record<string, any> = {},
) {
  const amountMinor = over.amountMinor ?? 199_00;
  return model.seed({
    userId: new Types.ObjectId(userId),
    name: 'Netflix',
    category: 'Entertainment',
    amountMinor,
    billingCycle: 'Monthly',
    nextBillingDate: '2026-12-25',
    annualCostMinor: amountMinor * 12,
    icon: 'tv',
    ...over,
  });
}

const createDto = {
  name: 'Spotify',
  category: 'Entertainment' as any,
  amount: 119.5,
  billingCycle: 'Monthly' as const,
  nextBillingDate: '2026-12-20',
  icon: 'music',
};

describe('SubscriptionsService', () => {
  describe('create', () => {
    it('stores amount and annual cost in paise for the caller, returns rupees', async () => {
      const { service, model } = build();
      const res = await service.create(USER_A, createDto);

      const stored = model.create.mock.calls[0][0];
      expect(String(stored.userId)).toBe(USER_A);
      expect(stored.amountMinor).toBe(11950);
      expect(stored.annualCostMinor).toBe(11950 * 12);
      expect(stored).not.toHaveProperty('amount');
      expect(stored.autoPayMethod).toBe('UPI AutoPay');
      expect(stored.remindBeforeDays).toBe(3);
      expect(res).toMatchObject({ amount: 119.5, annualCost: 1434 });
    });

    it.each([
      ['Monthly', 1200],
      ['Quarterly', 400],
      ['Yearly', 100],
    ] as const)('annual cost for %s billing', async (billingCycle, annual) => {
      const { service } = build();
      const res = await service.create(USER_A, { ...createDto, amount: 100, billingCycle });
      expect(res.annualCost).toBe(annual);
    });
  });

  describe('findAll', () => {
    it('lists only the caller’s subscriptions', async () => {
      const { service, model } = build();
      seedSub(model, USER_A);
      seedSub(model, USER_B);
      const res = await service.findAll(USER_A);
      expect(res).toHaveLength(1);
      expect(res[0].amount).toBe(199);
      expect(String(model.find.mock.calls[0][0].userId)).toBe(USER_A);
    });

    it('flags all but the cheapest in a category as redundant, ignoring other users', async () => {
      const { service, model } = build();
      const cheap = seedSub(model, USER_A, { name: 'Cheap', amountMinor: 99_00 });
      const pricey = seedSub(model, USER_A, { name: 'Pricey', amountMinor: 499_00 });
      const alone = seedSub(model, USER_A, { name: 'Gym', category: 'Health' });
      // Another user's cheaper sub in the same category must not make A's cheap one redundant.
      seedSub(model, USER_B, { amountMinor: 1_00 });

      const byId = Object.fromEntries((await service.findAll(USER_A)).map((s) => [s.id, s]));
      expect(byId[String(cheap._id)].isRedundant).toBe(false);
      expect(byId[String(pricey._id)].isRedundant).toBe(true);
      expect(byId[String(alone._id)].isRedundant).toBe(false);
    });

    it('compares yearly cost, so a cheap yearly plan beats a pricier monthly one', async () => {
      const { service, model } = build();
      const yearly = seedSub(model, USER_A, {
        name: 'Yearly',
        amountMinor: 1200_00,
        billingCycle: 'Yearly',
        annualCostMinor: 1200_00,
      });
      const monthly = seedSub(model, USER_A, { name: 'Monthly', amountMinor: 199_00 });

      const byId = Object.fromEntries((await service.findAll(USER_A)).map((s) => [s.id, s]));
      expect(byId[String(yearly._id)].isRedundant).toBe(false);
      expect(byId[String(monthly._id)].isRedundant).toBe(true);
    });

    it('groups categories case- and whitespace-insensitively', async () => {
      const { service, model } = build();
      seedSub(model, USER_A, { category: 'Entertainment', amountMinor: 100 });
      const dup = seedSub(model, USER_A, { category: ' entertainment ', amountMinor: 200 });
      const res = await service.findAll(USER_A);
      expect(res.find((s) => s.id === String(dup._id))!.isRedundant).toBe(true);
    });
  });

  describe('update', () => {
    it('recomputes annual cost in paise from a new amount', async () => {
      const { service, model } = build();
      const doc = seedSub(model, USER_A, { amountMinor: 100_00, billingCycle: 'Quarterly' });
      const res = await service.update(USER_A, String(doc._id), { amount: 250.25 });

      expect(doc.amountMinor).toBe(25025);
      expect(doc.annualCostMinor).toBe(25025 * 4);
      expect(doc).not.toHaveProperty('amount');
      expect(res).toMatchObject({ amount: 250.25, annualCost: 1001 });
    });

    it('recomputes annual cost from a new billing cycle with the stored amount', async () => {
      const { service, model } = build();
      const doc = seedSub(model, USER_A, { amountMinor: 1000_00, billingCycle: 'Monthly' });
      await service.update(USER_A, String(doc._id), { billingCycle: 'Yearly' });
      expect(doc.annualCostMinor).toBe(1000_00);
    });

    it('cannot update another user’s subscription', async () => {
      const { service, model } = build();
      const theirs = seedSub(model, USER_B, { amountMinor: 500 });
      await expect(
        service.update(USER_A, String(theirs._id), { amount: 1 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(theirs.amountMinor).toBe(500);
      expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes the caller’s subscription', async () => {
      const { service, model } = build();
      const doc = seedSub(model, USER_A);
      await service.remove(USER_A, String(doc._id));
      expect(model.store).toHaveLength(0);
    });

    it('cannot delete another user’s subscription', async () => {
      const { service, model } = build();
      const theirs = seedSub(model, USER_B);
      await expect(service.remove(USER_A, String(theirs._id))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(model.store).toHaveLength(1);
    });
  });

  describe('getMonthlyChangePercent', () => {
    it('is null when nothing is older than 30 days', async () => {
      const { service, model } = build();
      seedSub(model, USER_A);
      await expect(service.getMonthlyChangePercent(USER_A)).resolves.toBeNull();
    });

    it('compares monthly-equivalent spend against what existed 30 days ago', async () => {
      const { service, model } = build();
      const old = new Date(Date.now() - 60 * DAY);
      seedSub(model, USER_A, { amountMinor: 100_00, createdAt: old });
      seedSub(model, USER_A, {
        amountMinor: 600_00,
        billingCycle: 'Yearly',
        createdAt: new Date(),
      }); // ₹50/month
      seedSub(model, USER_B, { amountMinor: 1_000_00, createdAt: new Date() });

      await expect(service.getMonthlyChangePercent(USER_A)).resolves.toBe(50);
    });
  });

  describe('sumRedundantMonthlyEquivalent', () => {
    it('sums the monthly equivalent of redundant subscriptions in rupees', async () => {
      const { service, model } = build();
      seedSub(model, USER_A, { amountMinor: 99_00 });
      seedSub(model, USER_A, { amountMinor: 499_00 }); // redundant: ₹499/month
      seedSub(model, USER_B, { amountMinor: 999_00 });
      seedSub(model, USER_B, { amountMinor: 1_999_00 });

      await expect(service.sumRedundantMonthlyEquivalent(USER_A)).resolves.toBe(499);
    });
  });

  describe('deleteAllForUser', () => {
    it('removes only the caller’s subscriptions', async () => {
      const { service, model } = build();
      seedSub(model, USER_A);
      seedSub(model, USER_B);
      await service.deleteAllForUser(USER_A);
      expect(model.store).toHaveLength(1);
      expect(String(model.store[0].userId)).toBe(USER_B);
    });
  });
});
