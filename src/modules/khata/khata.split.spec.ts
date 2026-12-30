import { MongooseModule } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Types } from 'mongoose';

import { TransactionsService } from '@/modules/transactions/transactions.service';
import { KhataModule } from './khata.module';
import { KhataService } from './khata.service';

describe('KhataService.splitWithFriends', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let khata: KhataService;
  let transactions: TransactionsService;
  let me: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(mongod.getUri()), KhataModule],
    }).compile();
    khata = moduleRef.get(KhataService);
    transactions = moduleRef.get(TransactionsService, { strict: false });
  }, 60_000);
  beforeEach(() => (me = new Types.ObjectId().toString()));
  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  const dinner = {
    title: 'Dinner',
    totalAmount: 100,
    date: '2026-12-20',
    friends: [
      { personName: 'Amit', phone: '9876543210', amount: 33.33 },
      { personName: 'Neha', amount: 33.33 },
    ],
  };

  it('I paid: each friend owes me their share and I keep the leftover paisa', async () => {
    const res = await khata.splitWithFriends(me, dinner);
    expect(res.myShare).toBe(33.34);
    expect(res.transaction).toBeUndefined();
    expect(res.entries.map((e) => [e.personName, e.type, e.amount, e.notes, e.status])).toEqual([
      ['Amit', 'gave', 33.33, 'Dinner', 'pending'],
      ['Neha', 'gave', 33.33, 'Dinner', 'pending'],
    ]);
    expect(await khata.findAll(me)).toHaveLength(2);
  });

  it('a friend paid: I owe only that friend, only my share', async () => {
    const res = await khata.splitWithFriends(me, { ...dinner, paidBy: 'amit' });
    expect(res.entries.map((e) => [e.personName, e.phone, e.type, e.amount])).toEqual([
      ['Amit', '9876543210', 'took', 33.34],
    ]);
  });

  it('adds only my own share to spending when asked', async () => {
    const res = await khata.splitWithFriends(me, { ...dinner, spendingCategory: 'Food' });
    expect(res.transaction).toMatchObject({ amount: 33.34, category: 'Food', type: 'expense' });
  });

  it('saves nothing when the spending entry fails', async () => {
    const spy = jest.spyOn(transactions, 'create').mockRejectedValueOnce(new Error('down'));
    await expect(
      khata.splitWithFriends(me, { ...dinner, spendingCategory: 'Food' }),
    ).rejects.toThrow('down');
    spy.mockRestore();
    expect(await khata.findAll(me)).toEqual([]);
  });

  it.each([
    ['shares above the total', { totalAmount: 50 }, 'more than the total'],
    ['an unknown payer', { paidBy: 'Zoya' }, 'must be one of the friends'],
    [
      'the same friend twice',
      { friends: [dinner.friends[0], { personName: 'AMIT', amount: 1 }] },
      'only once',
    ],
    ['nothing owed', { totalAmount: 66.66, paidBy: 'Neha' }, 'nothing to record'],
  ])('rejects %s', async (_name, patch, message) => {
    await expect(khata.splitWithFriends(me, { ...dinner, ...patch })).rejects.toThrow(message);
    expect(await khata.findAll(me)).toEqual([]);
  });
});
