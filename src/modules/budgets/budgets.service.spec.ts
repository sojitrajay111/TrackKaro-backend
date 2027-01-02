import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';

import { localDateKey } from '@/common/date/local-date.util';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  Transaction,
  TransactionDocument,
  TransactionSchema,
} from '@/modules/transactions/schemas/transaction.schema';
import { BudgetsService } from './budgets.service';
import { CategoryBudget, CategoryBudgetSchema } from './schemas/category-budget.schema';

describe('BudgetsService.checkThreshold', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let budgetsService: BudgetsService;
  let notificationsService: NotificationsService;
  let transactionModel: Model<TransactionDocument>;

  // Each test uses its own fake ObjectId so notifications/transactions from one test can't
  // leak into another's assertions without needing to wipe shared collections between tests.
  let nextUserId = 1;
  const freshUserId = () => String(nextUserId++).padStart(24, '0');

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();

    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(mongod.getUri()),
        MongooseModule.forFeature([
          { name: CategoryBudget.name, schema: CategoryBudgetSchema },
          { name: Transaction.name, schema: TransactionSchema },
        ]),
        NotificationsModule,
      ],
      providers: [BudgetsService],
    }).compile();

    budgetsService = moduleRef.get(BudgetsService);
    notificationsService = moduleRef.get(NotificationsService);
    transactionModel = moduleRef.get(getModelToken(Transaction.name));
  }, 60_000);

  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  /** Saves an expense dated today (or `date`), then checks the budget, as TransactionsService does. */
  const spend = async (
    userId: string,
    category: string,
    amountMinor: number,
    date = localDateKey(),
  ) => {
    await transactionModel.create({
      userId: new Types.ObjectId(userId),
      title: 'Expense',
      merchant: 'Shop',
      amountMinor,
      type: 'expense',
      category,
      date,
      paymentMethod: 'UPI',
    });
    await budgetsService.checkThreshold(userId, category);
  };

  it('does nothing when no budget is set for the category', async () => {
    const userId = freshUserId();
    await spend(userId, 'Food', 100_00);
    expect(await notificationsService.findAll(userId)).toHaveLength(0);
  });

  it('does nothing under 80% of the limit', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Food', 1000); // ₹1000 limit
    await spend(userId, 'Food', 500_00); // ₹500 spent — 50%
    expect(await notificationsService.findAll(userId)).toHaveLength(0);
  });

  it('fires a near-limit alert at 80%-99% of the budget', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Shopping', 1000); // ₹1000 limit
    await spend(userId, 'Shopping', 850_00); // ₹850 — 85%

    const notifications = await notificationsService.findAll(userId);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toContain('Budget Alert');
    expect(notifications[0].title).not.toContain('Exceeded');
  });

  it('fires an exceeded alert at 100%+ of the budget, accounting for prior spend', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Travel', 1000); // ₹1000 limit

    await spend(userId, 'Travel', 700_00);
    // Adding ₹400 more pushes total to ₹1100 — over the ₹1000 limit.
    await spend(userId, 'Travel', 400_00);

    const notifications = await notificationsService.findAll(userId);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toContain('Exceeded');
  });

  it('does not send duplicate alerts on subsequent transactions once threshold is crossed', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Food', 1000); // ₹1000 limit

    // First transaction crosses 85%
    await spend(userId, 'Food', 850_00);
    expect(await notificationsService.findAll(userId)).toHaveLength(1);

    // Second transaction still in near-limit range (87%) should NOT create duplicate alert
    await spend(userId, 'Food', 20_00);
    expect(await notificationsService.findAll(userId)).toHaveLength(1);
  });

  it('counts the new expense once in the alert', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Education', 1500);
    await spend(userId, 'Education', 799_00); // 53%: counted twice it would be over the limit
    expect(await notificationsService.findAll(userId)).toHaveLength(0);
  });

  it('ignores an expense dated in another month', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Rent', 1000);
    await spend(userId, 'Rent', 5000_00, '2020-01-15');
    expect(await notificationsService.findAll(userId)).toHaveLength(0);
  });

  it('never fires when the limit is 0 (budget effectively disabled)', async () => {
    const userId = freshUserId();
    await budgetsService.upsert(userId, 'Health', 0);
    await spend(userId, 'Health', 10_000_00);
    expect(await notificationsService.findAll(userId)).toHaveLength(0);
  });
});
