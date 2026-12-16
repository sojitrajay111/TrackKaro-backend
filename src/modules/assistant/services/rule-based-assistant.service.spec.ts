import { RuleBasedAssistantService } from './rule-based-assistant.service';
import { AffordabilityPayload } from '../types';
import { localDateKey } from '@/common/date/local-date.util';

type Tx = { type: 'income' | 'expense'; amount: number; date: string; category: string };

/** "YYYY-MM-DD" (the stored format) for a day `n` months before the current India-time month. */
function monthsAgo(n: number, day = 10): string {
  const [y, m] = localDateKey().split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 - n, day));
  return d.toISOString().slice(0, 10);
}

function build(opts: {
  tx?: Tx[];
  budgets?: { category: string; limit: number }[];
  bills?: number[];
}) {
  const all = opts.tx ?? [];
  // Same results the database aggregation would give for these rows.
  const transactions = {
    findAll: jest.fn().mockResolvedValue({ items: all, total: 0 }),
    typeTotals: jest.fn(async () => ({
      income: all.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0),
      expense: all.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0),
    })),
    categoryTotals: jest.fn(
      async (_u: string, f: { type: string; month?: string; category?: string }) => {
        const byCat = new Map<string, { category: string; total: number; count: number }>();
        for (const t of all) {
          if (t.type !== f.type) continue;
          if (f.month && !t.date.startsWith(f.month)) continue;
          if (f.category && t.category !== f.category) continue;
          const row = byCat.get(t.category) ?? { category: t.category, total: 0, count: 0 };
          row.total += t.amount;
          row.count += 1;
          byCat.set(t.category, row);
        }
        return [...byCat.values()];
      },
    ),
  };
  const budgets = { findAll: jest.fn().mockResolvedValue(opts.budgets ?? []) };
  const reminders = {
    findAll: jest.fn().mockResolvedValue(
      (opts.bills ?? []).map((amount) => ({
        title: 'Bill',
        amount,
        dueDate: '2099-01-01',
        status: 'pending',
      })),
    ),
  };
  return new RuleBasedAssistantService(
    transactions as any,
    {} as any,
    reminders as any,
    {} as any,
    {} as any,
    budgets as any,
  );
}

async function afford(service: RuleBasedAssistantService, amount: number) {
  const reply = await service.replyAffordability('user-1', amount, 'phone');
  return reply.payload as AffordabilityPayload;
}

describe('RuleBasedAssistantService affordability', () => {
  it('uses the balance when income is recorded', async () => {
    const service = build({
      tx: [
        { type: 'income', amount: 50000, date: monthsAgo(0, 1), category: 'Salary' },
        { type: 'expense', amount: 5000, date: monthsAgo(0, 2), category: 'Food' },
      ],
      budgets: [{ category: 'Food', limit: 20000 }],
    });
    const p = await afford(service, 3000);
    expect(p.basis).toBe('balance');
    expect(p.verdict).toBe('safe');
    expect(p.metrics.currentBalance).toBe(45000);
  });

  it('uses the budget when only expenses and budgets exist', async () => {
    const service = build({
      tx: [{ type: 'expense', amount: 6000, date: monthsAgo(0, 2), category: 'Food' }],
      budgets: [{ category: 'Food', limit: 10000 }],
    });
    const fits = await afford(service, 3000);
    expect(fits.basis).toBe('budget');
    expect(fits.verdict).toBe('safe');
    expect(fits.metrics.safeSpendingLimit).toBe(4000);

    const over = await afford(service, 5000);
    expect(over.verdict).toBe('caution');

    const huge = await afford(service, 20000);
    expect(huge.verdict).toBe('danger');
  });

  it('compares with usual monthly spending when there is no income or budget', async () => {
    const service = build({
      tx: [
        { type: 'expense', amount: 20000, date: monthsAgo(1), category: 'Food' },
        { type: 'expense', amount: 20000, date: monthsAgo(2), category: 'Food' },
      ],
    });
    const small = await afford(service, 2000); // 10%
    expect(small.basis).toBe('average');
    expect(small.metrics.averageMonthlySpend).toBe(20000);
    expect(small.verdict).toBe('safe');

    expect((await afford(service, 6000)).verdict).toBe('caution'); // 30%
    expect((await afford(service, 15000)).verdict).toBe('danger'); // 75%
  });

  it('says there is not enough data when nothing is recorded', async () => {
    const p = await afford(build({}), 1000);
    expect(p.basis).toBe('none');
    expect(p.verdict).toBe('caution');
    expect(p.actionButton).toBeUndefined();
  });

  it('builds a spending summary payload for the chat card', async () => {
    const service = build({
      tx: [
        { type: 'expense', amount: 3000, date: monthsAgo(0, 2), category: 'Rent' },
        { type: 'expense', amount: 1000, date: monthsAgo(0, 3), category: 'Food' },
        { type: 'expense', amount: 9999, date: monthsAgo(1, 3), category: 'Food' },
      ],
    });
    const { payload } = await service.buildSpendingSummary('user-1');
    expect(payload).toMatchObject({
      totalSpent: 4000,
      transactionCount: 2,
      categories: [
        { category: 'Rent', amount: 3000, percent: 75 },
        { category: 'Food', amount: 1000, percent: 25 },
      ],
    });
    expect(payload?.month).toBe(monthsAgo(0).slice(0, 7));
    expect(payload).toMatchObject({ otherCategoryCount: 0, otherAmount: 0 });
    expect((await build({}).buildSpendingSummary('user-1')).payload).toBeNull();
  });

  it('puts categories beyond the top 5 in "other" so rows add up to the total', async () => {
    const cats = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const service = build({
      tx: cats.map((category, i) => ({
        type: 'expense' as const,
        amount: 1000 - i * 100,
        date: monthsAgo(0, 2),
        category,
      })),
    });
    const { payload } = await service.buildSpendingSummary('user-1');
    expect(payload?.categories.map((c) => c.category)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(payload?.otherCategoryCount).toBe(2);
    expect(payload?.otherAmount).toBe(500 + 400); // F + G
    const listed = payload!.categories.reduce((s, c) => s + c.amount, 0);
    expect(listed + payload!.otherAmount).toBe(payload!.totalSpent);
  });

  it('counts the 1st of the month as this month in India even while UTC is still last month', async () => {
    jest.useFakeTimers();
    // 1 Jan 2027, 01:00 IST = 31 Dec 2026, 19:30 UTC
    jest.setSystemTime(new Date('2026-12-31T19:30:00Z'));
    try {
      const service = build({
        tx: [
          { type: 'expense', amount: 500, date: '2027-01-01', category: 'Food' },
          { type: 'expense', amount: 9000, date: '2026-12-20', category: 'Rent' },
        ],
      });
      const { payload } = await service.buildSpendingSummary('user-1');
      expect(payload?.month).toBe('2027-01');
      expect(payload?.monthLabel).toBe('January');
      expect(payload?.totalSpent).toBe(500);
    } finally {
      jest.useRealTimers();
    }
  });

  it('safe-spend answer for an expenses-only user uses the budget, not ₹0', async () => {
    const service = build({
      tx: [{ type: 'expense', amount: 6000, date: monthsAgo(0, 2), category: 'Food' }],
      budgets: [{ category: 'Food', limit: 10000 }],
    });
    const text = await service.replySafeSpend('user-1');
    expect(text).toContain('₹4,000');
    expect(text).not.toContain('Safe Spending Limit: ₹0');
  });
});
