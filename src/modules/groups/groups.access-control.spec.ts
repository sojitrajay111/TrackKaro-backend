import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';

import { GroupsService } from './groups.service';

/**
 * Who may change a group expense: only the group owner or the member who added it. Other
 * members can see it (canEdit: false) but not edit or delete it; outsiders can't reach it.
 * Uses in-memory fake models; ids compare as strings, like after Mongoose casting.
 */
const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

const OWNER = new Types.ObjectId();
const CREATOR = new Types.ObjectId(); // linked member who added the expense
const MEMBER = new Types.ObjectId(); // linked member who did not add it
const STRANGER = new Types.ObjectId(); // not in the group at all

function makeGroup() {
  const group: Record<string, any> = {
    _id: new Types.ObjectId(),
    userId: OWNER,
    name: 'Flat',
    category: 'Home',
    inviteCode: 'TKABCDEFGH',
    simplifyDebts: true,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    members: [
      { id: 'm1', name: 'You', linkedUserId: OWNER, status: 'registered' },
      { id: 'm2', name: 'Chetan', linkedUserId: CREATOR, status: 'registered' },
      { id: 'm3', name: 'Meera', linkedUserId: MEMBER, status: 'registered' },
      { id: 'm4', name: 'Guest', linkedUserId: null, status: 'ghost' },
    ],
  };
  group.save = jest.fn(async () => group);
  group.deleteOne = jest.fn(async () => undefined);
  return group;
}

function makeExpense(groupId: Types.ObjectId, addedBy: Types.ObjectId | undefined) {
  const expense: Record<string, any> = {
    _id: new Types.ObjectId(),
    groupId,
    userId: addedBy,
    title: 'Groceries',
    totalAmountMinor: 900_00,
    paidBy: 'Chetan',
    date: '2026-11-02',
    splitType: 'equal',
    splits: [
      { memberName: 'You', amountMinor: 300_00 },
      { memberName: 'Chetan', amountMinor: 300_00 },
      {
        memberName: 'Meera',
        amountMinor: 300_00,
        confirmedTransactionId: new Types.ObjectId().toString(),
      },
    ],
  };
  expense.save = jest.fn(async () => expense);
  return expense;
}

function build() {
  const group = makeGroup();
  const otherGroup: Record<string, any> = makeGroup();
  const expenses = [
    makeExpense(group._id, CREATOR),
    makeExpense(group._id, OWNER),
    makeExpense(group._id, undefined), // legacy expense from before `userId` was recorded
  ];
  const foreignExpense = makeExpense(otherGroup._id, CREATOR);
  const allExpenses = [...expenses, foreignExpense];
  const allGroups = [group, otherGroup];

  const groupModel = {
    findById: jest.fn((id: unknown) => ({
      exec: async () => allGroups.find((g) => same(g._id, id)) ?? null,
    })),
    find: jest.fn((filter: { $or: Record<string, unknown>[] }) => {
      const uid = filter.$or[0].userId;
      const exec = async () =>
        allGroups.filter(
          (g) => same(g.userId, uid) || g.members.some((m: any) => same(m.linkedUserId, uid)),
        );
      return { sort: () => ({ exec }), exec };
    }),
    exists: jest.fn(async () => null),
  };
  const created: Record<string, any>[] = [];
  const expenseModel = {
    findOne: jest.fn((filter: { _id: unknown; groupId: unknown }) => ({
      exec: async () =>
        allExpenses.find((e) => same(e._id, filter._id) && same(e.groupId, filter.groupId)) ?? null,
    })),
    find: jest.fn((filter: Record<string, any>) => {
      const ids: unknown[] = filter.groupId?.$in ?? [filter.groupId];
      const exec = async () => allExpenses.filter((e) => ids.some((id) => same(id, e.groupId)));
      return { sort: () => ({ exec }), exec };
    }),
    create: jest.fn(async (data: Record<string, any>) => {
      const doc = { _id: new Types.ObjectId(), ...data };
      created.push(doc);
      return doc;
    }),
    deleteMany: jest.fn(() => ({ exec: async () => ({ deletedCount: 0 }) })),
  };
  const notifications = { create: jest.fn().mockResolvedValue(undefined) };
  const transactions = {
    syncGroupShare: jest.fn().mockResolvedValue(undefined),
    removeGroupShares: jest.fn().mockResolvedValue(undefined),
  };
  const users = {
    findById: jest.fn(async () => ({ name: 'Someone' })),
    upiIdsFor: jest.fn(async () => new Map()),
  };
  const service = new GroupsService(
    groupModel as any,
    expenseModel as any,
    { simplify: jest.fn(() => []), pairwise: jest.fn(() => []) } as any,
    notifications as any,
    transactions as any,
    users as any,
  );
  return {
    service,
    group,
    otherGroup,
    byCreator: expenses[0],
    byOwner: expenses[1],
    legacy: expenses[2],
    foreignExpense,
    expenseModel,
    created,
    notifications,
    transactions,
  };
}

const s = (id: Types.ObjectId) => id.toString();

describe('GroupsService — who may edit or delete a group expense', () => {
  describe('updateExpense', () => {
    it.each([
      ['the group owner', OWNER],
      ['the member who added it', CREATOR],
    ])('allows %s', async (_label, actor) => {
      const { service, group, byCreator } = build();
      const res = await service.updateExpense(s(actor), s(group._id), s(byCreator._id), {
        title: 'Weekly groceries',
      });
      expect(res.title).toBe('Weekly groceries');
      expect(byCreator.save).toHaveBeenCalled();
    });

    it('forbids another member who did not add it, and changes nothing', async () => {
      const { service, group, byCreator, transactions, notifications } = build();
      await expect(
        service.updateExpense(s(MEMBER), s(group._id), s(byCreator._id), {
          title: 'Hijacked',
          totalAmount: 1,
          splits: [{ memberName: 'Meera', amount: 1 }],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(byCreator.title).toBe('Groceries');
      expect(byCreator.totalAmountMinor).toBe(900_00);
      expect(byCreator.save).not.toHaveBeenCalled();
      expect(transactions.syncGroupShare).not.toHaveBeenCalled();
      expect(transactions.removeGroupShares).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('forbids the creator of one expense from editing an expense the owner added', async () => {
      const { service, group, byOwner } = build();
      await expect(
        service.updateExpense(s(CREATOR), s(group._id), s(byOwner._id), { title: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(byOwner.save).not.toHaveBeenCalled();
    });

    it('lets only the owner edit a legacy expense with no recorded creator', async () => {
      const { service, group, legacy } = build();
      await expect(
        service.updateExpense(s(CREATOR), s(group._id), s(legacy._id), { title: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.updateExpense(s(OWNER), s(group._id), s(legacy._id), { title: 'ok' }),
      ).resolves.toMatchObject({ title: 'ok' });
    });

    it('forbids someone outside the group', async () => {
      const { service, group, byCreator } = build();
      await expect(
        service.updateExpense(s(STRANGER), s(group._id), s(byCreator._id), { title: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(byCreator.save).not.toHaveBeenCalled();
    });

    it('does not reach an expense of another group through this group’s id', async () => {
      const { service, group, foreignExpense } = build();
      await expect(
        service.updateExpense(s(OWNER), s(group._id), s(foreignExpense._id), { title: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(foreignExpense.save).not.toHaveBeenCalled();
    });

    it('stores an edited amount and splits in paise and returns rupees', async () => {
      const { service, group, byCreator, transactions } = build();
      const res = await service.updateExpense(s(OWNER), s(group._id), s(byCreator._id), {
        totalAmount: 100.5,
        splits: [
          { memberName: 'Chetan', amount: 50.25 },
          { memberName: 'Meera', amount: 50.25 },
        ],
      });
      expect(byCreator.totalAmountMinor).toBe(10050);
      expect(byCreator.splits.map((x: any) => x.amountMinor)).toEqual([5025, 5025]);
      expect(res.totalAmount).toBe(100.5);
      // Meera's confirmed personal copy follows the new amount, in rupees.
      expect(transactions.syncGroupShare).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ amount: 50.25 }),
      );
    });
  });

  describe('deleteExpense', () => {
    it.each([
      ['the group owner', OWNER],
      ['the member who added it', CREATOR],
    ])('allows %s and removes confirmed copies', async (_label, actor) => {
      const { service, group, byCreator, transactions } = build();
      const confirmedId = byCreator.splits[2].confirmedTransactionId;
      await service.deleteExpense(s(actor), s(group._id), s(byCreator._id));
      expect(byCreator.deletedAt).toBeInstanceOf(Date);
      expect(transactions.removeGroupShares).toHaveBeenCalledWith([confirmedId]);
    });

    it('forbids another member who did not add it, and deletes nothing', async () => {
      const { service, group, byCreator, transactions, notifications } = build();
      await expect(
        service.deleteExpense(s(MEMBER), s(group._id), s(byCreator._id)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(byCreator.deletedAt).toBeUndefined();
      expect(transactions.removeGroupShares).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('forbids a member from deleting a legacy expense with no recorded creator', async () => {
      const { service, group, legacy } = build();
      await expect(
        service.deleteExpense(s(MEMBER), s(group._id), s(legacy._id)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.deletedAt).toBeUndefined();
    });

    it('forbids someone outside the group', async () => {
      const { service, group, byCreator } = build();
      await expect(
        service.deleteExpense(s(STRANGER), s(group._id), s(byCreator._id)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(byCreator.deletedAt).toBeUndefined();
    });

    it('reports an unknown group as NotFound', async () => {
      const { service, byCreator } = build();
      await expect(
        service.deleteExpense(s(OWNER), s(new Types.ObjectId()), s(byCreator._id)),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('canEdit flag in findAll', () => {
    it.each([
      ['owner', OWNER, { creator: true, owner: true, legacy: true }],
      ['creator', CREATOR, { creator: true, owner: false, legacy: false }],
      ['other member', MEMBER, { creator: false, owner: false, legacy: false }],
    ])('is right for the %s', async (_label, viewer, expected) => {
      const { service, group, byCreator, byOwner, legacy } = build();
      const [g] = (await service.findAll(s(viewer))).filter((x) => x.id === s(group._id));
      const flag = (id: Types.ObjectId) => g.expenses.find((e) => e.id === s(id))!.canEdit;
      expect({
        creator: flag(byCreator._id),
        owner: flag(byOwner._id),
        legacy: flag(legacy._id),
      }).toEqual(expected);
    });

    it('does not list groups the caller is not part of', async () => {
      const { service, otherGroup } = build();
      otherGroup.userId = new Types.ObjectId();
      otherGroup.members = [];
      const groups = await service.findAll(s(STRANGER));
      expect(groups).toEqual([]);
    });
  });

  describe('addExpense', () => {
    it('records the adder and stores paise, so that member can edit it later', async () => {
      const { service, group, created } = build();
      const res = await service.addExpense(s(MEMBER), s(group._id), {
        title: 'Cab',
        totalAmount: 333.33,
        paidBy: 'Meera',
        date: '2026-11-04',
        splitType: 'equal',
        splits: [
          { memberName: 'Meera', amount: 111.11 },
          { memberName: 'You', amount: 111.11 },
          { memberName: 'Chetan', amount: 111.11 },
        ],
      });
      expect(same(created[0].userId, MEMBER)).toBe(true);
      expect(created[0].totalAmountMinor).toBe(33333);
      expect(created[0].splits.reduce((a: number, x: any) => a + x.amountMinor, 0)).toBe(33333);
      expect(res).toMatchObject({ totalAmount: 333.33, canEdit: true });
    });

    it('forbids someone outside the group', async () => {
      const { service, group, created } = build();
      await expect(
        service.addExpense(s(STRANGER), s(group._id), {
          title: 'x',
          totalAmount: 1,
          paidBy: 'You',
          date: '2026-11-04',
          splitType: 'equal',
          splits: [{ memberName: 'You', amount: 1 }],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(created).toHaveLength(0);
    });
  });

  describe('group-level changes are owner-only', () => {
    it('forbids a member from renaming the group', async () => {
      const { service, group } = build();
      await expect(
        service.update(s(MEMBER), s(group._id), { name: 'Mine now' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(group.name).toBe('Flat');
      expect(group.save).not.toHaveBeenCalled();
    });

    it('forbids a member from deleting the group', async () => {
      const { service, group, expenseModel } = build();
      await expect(service.remove(s(CREATOR), s(group._id))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(group.deleteOne).not.toHaveBeenCalled();
      expect(expenseModel.deleteMany).not.toHaveBeenCalled();
    });

    it('lets the owner delete the group with its expenses', async () => {
      const { service, group, expenseModel } = build();
      await service.remove(s(OWNER), s(group._id));
      expect(group.deleteOne).toHaveBeenCalled();
      const [filter] = expenseModel.deleteMany.mock.calls[0] as unknown as [
        { groupId: Types.ObjectId },
      ];
      expect(same(filter.groupId, group._id)).toBe(true);
    });
  });
});
