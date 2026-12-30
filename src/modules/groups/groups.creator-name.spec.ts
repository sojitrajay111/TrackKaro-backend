import { MongooseModule } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { UsersService } from '@/modules/users/users.service';
import { GroupsModule } from './groups.module';
import { GroupsService } from './groups.service';

/**
 * The creator is stored as a member called "You". They still see "You"; everyone else must see
 * (and be able to save with) the creator's real name.
 */
describe('GroupsService — the creator is "You" only to themselves', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let groups: GroupsService;
  let users: UsersService;
  let n = 0;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(mongod.getUri()), GroupsModule],
    }).compile();
    groups = moduleRef.get(GroupsService);
    users = moduleRef.get(UsersService, { strict: false });
  }, 60_000);

  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  const user = async (name: string) =>
    (
      await users.create({ email: `u${++n}@example.com`, passwordHash: 'x', name })
    )._id.toString();

  /** Nisha creates a group with Rahul, who joins. She pays ₹600, split equally. */
  async function party(creatorName = 'Nisha', others: string[] = []) {
    const owner = await user(creatorName);
    const rahul = await user('Rahul');
    const g = await groups.create(owner, {
      name: 'Party',
      category: 'Other',
      members: ['You', 'Rahul', ...others].map((name) => ({ name })),
    });
    const joined = await groups.joinGroup(rahul, {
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
    return { owner, rahul, g, joined, cake };
  }

  it('shows the real name in the group, its expenses, balances and pending splits', async () => {
    const { owner, rahul, g, joined, cake } = await party();
    expect(cake.paidBy).toBe('You');
    expect(joined.members.map((m) => m.name)).toEqual(['Nisha', 'Rahul']);
    expect(joined.currentMemberName).toBe('Rahul');

    const [seen] = await groups.findAll(rahul);
    expect(seen.members.map((m) => [m.name, m.isCurrentUser])).toEqual([
      ['Nisha', false],
      ['Rahul', true],
    ]);
    expect(seen.expenses[0].paidBy).toBe('Nisha');
    expect(seen.expenses[0].splits.map((s) => s.memberName)).toEqual(['Nisha', 'Rahul']);

    const balances = await groups.getBalances(rahul, g.id);
    expect(balances.members).toEqual([
      { name: 'Nisha', netMinor: 300_00 },
      { name: 'Rahul', netMinor: -300_00 },
    ]);
    expect(balances.settlements).toEqual([{ from: 'Rahul', to: 'Nisha', amountMinor: 300_00 }]);
    expect((await groups.getPendingConfirmations(rahul))[0]).toMatchObject({
      paidBy: 'Nisha',
      isPayer: false,
    });

    const [own] = await groups.findAll(owner);
    expect(own.members.map((m) => m.name)).toEqual(['You', 'Rahul']);
    expect(own.expenses[0].paidBy).toBe('You');
    expect((await groups.getPendingConfirmations(owner))[0]).toMatchObject({
      paidBy: 'You',
      isPayer: true,
    });
  });

  it('accepts the real name when another member adds, edits and settles', async () => {
    const { owner, rahul, g } = await party();
    const splits = [
      { memberName: 'Nisha', amount: 100 },
      { memberName: 'Rahul', amount: 100 },
    ];
    const cab = await groups.addExpense(rahul, g.id, {
      title: 'Cab',
      totalAmount: 200,
      paidBy: 'Nisha',
      date: '2026-10-21',
      splits,
    });
    expect(cab.paidBy).toBe('Nisha');
    const edited = await groups.updateExpense(rahul, g.id, cab.id, { paidBy: 'Rahul', splits });
    expect(edited.splits.map((s) => s.memberName)).toEqual(['Nisha', 'Rahul']);

    const paid = await groups.recordSettlement(rahul, g.id, {
      fromMember: 'Rahul',
      toMember: 'Nisha',
      amount: 200,
    });
    expect(paid).toMatchObject({ title: 'Rahul paid Nisha', settlementTo: 'Nisha' });

    const own = (await groups.findAll(owner))[0].expenses;
    expect(own.find((e) => e.isSettlement)).toMatchObject({
      title: 'Rahul paid You',
      settlementTo: 'You',
    });
    expect((await groups.getBalances(owner, g.id)).members).toEqual([
      { name: 'You', netMinor: 0 },
      { name: 'Rahul', netMinor: 0 },
    ]);
  });

  it('keeps the creator apart from a member with the same name', async () => {
    const { rahul, g } = await party('Nisha', ['Nisha']);
    const [seen] = await groups.findAll(rahul);
    expect(seen.members.map((m) => m.name)).toEqual(['Nisha (owner)', 'Rahul', 'Nisha']);
    const e = await groups.addExpense(rahul, g.id, {
      title: 'Tea',
      totalAmount: 50,
      paidBy: 'Nisha',
      date: '2026-10-22',
      splits: [{ memberName: 'Nisha (owner)', amount: 50 }],
    });
    expect(e).toMatchObject({ paidBy: 'Nisha', splits: [{ memberName: 'Nisha (owner)' }] });
  });
});
