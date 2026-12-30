import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { TransactionsService } from '@/modules/transactions/transactions.service';
import { UsersService } from '@/modules/users/users.service';
import { GroupsModule } from './groups.module';
import { GroupsService } from './groups.service';

describe('GroupsService — restore, history, leave, archive, UPI IDs', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let groups: GroupsService;
  let users: UsersService;
  let transactions: TransactionsService;
  let n = 0;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(mongod.getUri()), GroupsModule],
    }).compile();
    groups = moduleRef.get(GroupsService);
    users = moduleRef.get(UsersService, { strict: false });
    transactions = moduleRef.get(TransactionsService, { strict: false });
  }, 60_000);

  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  const user = async (name: string) =>
    (await users.create({ email: `l${++n}@example.com`, passwordHash: 'x', name }))._id.toString();

  /** Nisha owns the group, Rahul joined. She paid ₹600 split equally, so Rahul owes ₹300. */
  async function party() {
    const owner = await user('Nisha');
    const rahul = await user('Rahul');
    const g = await groups.create(owner, {
      name: 'Party',
      category: 'Other',
      members: [{ name: 'You' }, { name: 'Rahul' }],
    });
    await groups.joinGroup(rahul, {
      inviteCode: g.inviteCode,
      memberId: g.members.find((m) => m.name === 'Rahul')?.id,
    });
    const cake = await groups.addExpense(owner, g.id, {
      title: 'Cake',
      totalAmount: 600,
      paidBy: 'You',
      date: '2026-10-20',
      splitType: 'equal',
      splits: [
        { memberName: 'You', amount: 300 },
        { memberName: 'Rahul', amount: 300 },
      ],
    });
    return { owner, rahul, g, cake };
  }
  const settle = (userId: string, groupId: string) =>
    groups.recordSettlement(userId, groupId, {
      fromMember: 'Rahul',
      toMember: 'Nisha',
      amount: 300,
    });

  it('a deleted expense leaves lists, balances and pending splits, and comes back on restore', async () => {
    const { owner, rahul, g, cake } = await party();
    const tx = await groups.confirmExpenseSplit(rahul, g.id, cake.id, { category: 'Food' as any });
    await groups.deleteExpense(owner, g.id, cake.id);

    expect((await groups.findAll(rahul))[0].expenses).toEqual([]);
    expect((await groups.getBalances(owner, g.id)).totalGroupSpendMinor).toBe(0);
    expect(await groups.getPendingConfirmations(rahul)).toEqual([]);
    await expect(transactions.findOne(rahul, tx.id)).rejects.toThrow();
    await expect(groups.updateExpense(owner, g.id, cake.id, { title: 'Pie' })).rejects.toThrow(
      'not found',
    );

    const [deleted] = await groups.getDeletedExpenses(rahul, g.id);
    expect(deleted).toMatchObject({ title: 'Cake', deletedBy: 'Nisha', canEdit: false });
    // Same right as deleting: the owner or whoever added it.
    await expect(groups.restoreExpense(rahul, g.id, cake.id)).rejects.toThrow(ForbiddenException);

    await groups.restoreExpense(owner, g.id, cake.id);
    expect((await groups.getBalances(owner, g.id)).totalGroupSpendMinor).toBe(600_00);
    expect(await groups.getDeletedExpenses(owner, g.id)).toEqual([]);
    // Its personal copy was removed with it, so the share is offered again.
    expect(await groups.getPendingConfirmations(rahul)).toHaveLength(1);
  });

  it("won't restore an expense of somebody who was removed from the group", async () => {
    const { owner, rahul, g, cake } = await party();
    await groups.deleteExpense(owner, g.id, cake.id);
    await groups.leaveGroup(rahul, g.id);
    await groups.update(owner, g.id, { members: [{ name: 'You' }] });
    await expect(groups.restoreExpense(owner, g.id, cake.id)).rejects.toThrow(ConflictException);
  });

  it('records who changed what, with names as each person sees them', async () => {
    const { owner, rahul, g, cake } = await party();
    await groups.updateExpense(owner, g.id, cake.id, {
      title: 'Big cake',
      paidBy: 'Rahul',
      totalAmount: 800,
      splits: [
        { memberName: 'You', amount: 500 },
        { memberName: 'Rahul', amount: 300 },
      ],
    });
    // Saving with nothing changed isn't an edit.
    await groups.updateExpense(owner, g.id, cake.id, { title: 'Big cake' });

    const seen = await groups.getExpenseHistory(rahul, g.id, cake.id);
    expect(seen.map((h) => [h.action, h.by])).toEqual([
      ['edited', 'Nisha'],
      ['created', 'Nisha'],
    ]);
    expect(seen[0].changes).toEqual([
      { field: 'title', from: 'Cake', to: 'Big cake' },
      { field: 'amount', from: '600', to: '800' },
      { field: 'paidBy', from: 'Nisha', to: 'Rahul' },
      { field: 'share', member: 'Nisha', from: '300', to: '500' },
    ]);
    expect((await groups.getExpenseHistory(owner, g.id, cake.id))[0].by).toBe('You');
  });

  it('leaving needs a zero balance or an explicit force, and the owner cannot leave', async () => {
    const { owner, rahul, g } = await party();
    await expect(groups.leaveGroup(rahul, g.id)).rejects.toThrow('you owe ₹300');
    await expect(groups.leaveGroup(owner, g.id, true)).rejects.toThrow(BadRequestException);

    await settle(rahul, g.id);
    await groups.leaveGroup(rahul, g.id);
    expect(await groups.findAll(rahul)).toEqual([]);

    // The name stays for the old expenses, marked as gone, and can't join new ones.
    const [forOwner] = await groups.findAll(owner);
    expect(forOwner.members.find((m) => m.name === 'Rahul')).toMatchObject({
      hasLeft: true,
      linkedUserId: null,
    });
    await expect(
      groups.addExpense(owner, g.id, {
        title: 'Tea',
        totalAmount: 20,
        paidBy: 'You',
        date: '2026-10-21',
        splits: [{ memberName: 'Rahul', amount: 20 }],
      }),
    ).rejects.toThrow('has left');

    // Editing the group keeps the mark; joining again clears it.
    await groups.update(owner, g.id, { members: [{ name: 'You' }, { name: 'Rahul' }] });
    const back = await groups.joinGroup(rahul, {
      inviteCode: g.inviteCode,
      memberId: forOwner.members.find((m) => m.name === 'Rahul')?.id,
    });
    expect(back.members.find((m) => m.name === 'Rahul')?.hasLeft).toBe(false);
  });

  it('can be left with money owed when forced', async () => {
    const { rahul, g } = await party();
    await groups.leaveGroup(rahul, g.id, true);
    expect(await groups.findAll(rahul)).toEqual([]);
  });

  it('a member on no expense is removed completely', async () => {
    const owner = await user('Nisha');
    const rahul = await user('Rahul');
    const g = await groups.create(owner, { name: 'New', category: 'Other', members: [] });
    await groups.joinGroup(rahul, { inviteCode: g.inviteCode, memberName: 'Rahul' });
    await groups.leaveGroup(rahul, g.id);
    expect((await groups.findAll(owner))[0].members.map((m) => m.name)).toEqual(['You']);
  });

  it('archiving only affects the person who archived it', async () => {
    const { owner, rahul, g } = await party();
    await groups.setArchived(rahul, g.id, true);
    expect((await groups.findAll(rahul))[0].archived).toBe(true);
    expect((await groups.findAll(owner))[0].archived).toBe(false);
    await groups.setArchived(rahul, g.id, false);
    expect((await groups.findAll(rahul))[0].archived).toBe(false);
    await expect(groups.setArchived(await user('Zed'), g.id, true)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("shows a linked member's own UPI ID to the group", async () => {
    const { owner, rahul } = await party();
    await users.updateProfile(owner, { upiId: 'nisha@okaxis' });
    const [seen] = await groups.findAll(rahul);
    expect(seen.members.map((m) => m.upiId)).toEqual(['nisha@okaxis', undefined]);
    await users.updateProfile(owner, { upiId: '' });
    expect((await groups.findAll(rahul))[0].members[0].upiId).toBeUndefined();
  });
});
