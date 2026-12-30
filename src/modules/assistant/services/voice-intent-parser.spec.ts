import {
  mergeFollowUp,
  nextDayOfMonth,
  parseAmount,
  pastDate,
  quickVoiceIntent,
  ruleBasedVoiceIntent,
  sanitizeSlots,
} from './voice-intent-parser';

// Thursday 10 Dec 2026
const TODAY = '2026-12-10';
const GROUPS = [
  { id: 'g1', name: 'Goa Trip' },
  { id: 'g2', name: 'Flat 402' },
];
const parse = (text: string) => ruleBasedVoiceIntent(text, TODAY, GROUPS);

describe('quickVoiceIntent', () => {
  const quick = (text: string) => quickVoiceIntent(text, TODAY, GROUPS);

  it.each([
    ['Spent 250 on petrol', { amount: 250, title: 'Petrol', category: 'Fuel', date: TODAY }],
    ['paid ₹1,200 for groceries yesterday', { amount: 1200, date: '2026-12-09' }],
    ['Gave Rahul 2000', { personName: 'Rahul', amount: 2000, khataType: 'gave' }],
    ['gave 5k to Priya', { personName: 'Priya', amount: 5000, khataType: 'gave' }],
    ['borrowed 500 from Amit', { personName: 'Amit', amount: 500, khataType: 'took' }],
  ])('reads "%s"', (text, slots) => {
    expect(quick(text)?.slots).toMatchObject(slots);
    expect(quick(text)?.missing).toEqual([]);
  });

  it.each([
    'Spent 250 on petrol and 100 on milk',
    'spent 900 on goa trip',
    'spent 300 on chocolate',
    'gave tip 50',
    'gave him 200',
    'paid 500 for rent tomorrow',
    'Priya ko 300 diye',
    'remind me to pay rent',
    'how much did I spend on food',
    'spent 500',
  ])('leaves "%s" to the model', (text) => {
    expect(quick(text)).toBeNull();
  });
});

describe('voice intent rules (no Gemini)', () => {
  it('reads a product search', () => {
    const r = parse('find iphone 17 in black color');
    expect(r.intent).toBe('dealSearch');
    expect(r.slots.query).toBe('iphone 17 black');
    expect(r.slots.amount).toBeUndefined();
    expect(r.missing).toEqual([]);
  });

  it('asks for the title when only an amount was spent', () => {
    const r = parse('spent 500');
    expect(r.intent).toBe('expense');
    expect(r.slots.amount).toBe(500);
    expect(r.slots.date).toBe(TODAY);
    expect(r.missing).toEqual(['title']);
  });

  it('reads a full expense with payment method and yesterday', () => {
    const r = parse('paid 1200 for groceries yesterday by upi');
    expect(r.intent).toBe('expense');
    expect(r.slots).toMatchObject({
      amount: 1200,
      title: 'Groceries',
      category: 'Groceries',
      paymentMethod: 'UPI',
      date: '2026-12-09',
    });
    expect(r.missing).toEqual([]);
  });

  it('reads a khata entry (gave)', () => {
    const r = parse('gave Rahul 2000');
    expect(r.intent).toBe('khata');
    expect(r.slots).toMatchObject({ personName: 'Rahul', amount: 2000, khataType: 'gave' });
    expect(r.missing).toEqual([]);
  });

  it('reads a khata entry (took, Hinglish)', () => {
    const r = parse('Amit se 500 liye');
    expect(r.intent).toBe('khata');
    expect(r.slots).toMatchObject({ personName: 'Amit', amount: 500, khataType: 'took' });
  });

  it('reads a bill with a bare day of month', () => {
    const r = parse('electricity bill 1600 due on 15th');
    expect(r.intent).toBe('bill');
    expect(r.slots).toMatchObject({
      title: 'Electricity bill',
      amount: 1600,
      dueDate: '2026-12-15',
      category: 'Bills',
      frequency: 'One-time',
    });
    expect(r.missing).toEqual([]);
  });

  it('rolls a past day of month to next month for a bill', () => {
    expect(parse('rent 15000 due on 5th').slots.dueDate).toBe('2027-01-05');
  });

  it('reads a subscription', () => {
    const r = parse('netflix 649 every month');
    expect(r.intent).toBe('subscription');
    expect(r.slots).toMatchObject({
      title: 'Netflix',
      amount: 649,
      billingCycle: 'Monthly',
      category: 'Subscriptions',
      nextBillingDate: TODAY,
    });
    expect(r.missing).toEqual([]);
  });

  it('reads a task with a time', () => {
    const r = parse('remind me to call mom tomorrow at 7 pm');
    expect(r.intent).toBe('task');
    expect(r.slots.dueDate).toBe('2026-12-11');
    expect(r.slots.dueTime).toBe('19:00');
    expect(r.slots.title?.toLowerCase()).toContain('call mom');
    expect(r.missing).toEqual([]);
  });

  it('reads a group expense and resolves the group', () => {
    const r = parse('dinner 1800 split in goa trip');
    expect(r.intent).toBe('groupExpense');
    expect(r.slots).toMatchObject({
      groupId: 'g1',
      groupName: 'Goa Trip',
      amount: 1800,
      title: 'Dinner',
    });
    expect(r.missing).toEqual([]);
  });

  it('marks the group missing when none matches', () => {
    const r = parse('split 900 for movie');
    expect(r.intent).toBe('groupExpense');
    expect(r.missing).toEqual(['groupId']);
  });

  it('reads income', () => {
    const r = parse('got salary 50000');
    expect(r.intent).toBe('income');
    expect(r.slots).toMatchObject({ amount: 50000, title: 'Salary' });
  });

  it('reads a question', () => {
    expect(parse('how much did I spend on food this month').intent).toBe('question');
  });

  it('returns unknown for gibberish', () => {
    expect(parse('hello there').intent).toBe('unknown');
  });
});

describe('follow-up answers', () => {
  it('fills the title and re-guesses the category', () => {
    const first = parse('spent 500');
    const merged = mergeFollowUp(
      { intent: first.intent, slots: first.slots, askedFor: 'title' },
      'petrol',
      TODAY,
      GROUPS,
    );
    expect(merged?.intent).toBe('expense');
    expect(merged?.slots.title).toBe('Petrol');
  });

  it('fills the amount', () => {
    const merged = mergeFollowUp(
      { intent: 'expense', slots: { title: 'Petrol' }, askedFor: 'amount' },
      '₹750',
      TODAY,
      GROUPS,
    );
    expect(merged?.slots.amount).toBe(750);
  });

  it('matches a group name answer', () => {
    const merged = mergeFollowUp(
      { intent: 'groupExpense', slots: { amount: 900, title: 'Movie' }, askedFor: 'groupId' },
      'flat 402',
      TODAY,
      GROUPS,
    );
    expect(merged?.slots.groupId).toBe('g2');
  });

  it('treats a brand-new command as fresh', () => {
    expect(
      mergeFollowUp(
        { intent: 'expense', slots: { amount: 500 }, askedFor: 'title' },
        'gave Rahul 2000',
        TODAY,
        GROUPS,
      ),
    ).toBeNull();
  });
});

describe('sanitizeSlots (untrusted model/client data)', () => {
  it('drops bad enums, amounts, dates and foreign group ids', () => {
    const s = sanitizeSlots(
      {
        amount: -5,
        category: 'Weapons',
        paymentMethod: 'Bitcoin',
        date: '2026-13-40',
        dueTime: '25:99',
        khataType: 'stole',
        groupId: 'someone-elses-group',
        title: '  Petrol   pump  ',
        priority: 'high',
      },
      GROUPS,
    );
    expect(s).toEqual({ title: 'Petrol pump', priority: 'high' });
  });

  it('caps the amount and resolves a group by name', () => {
    expect(sanitizeSlots({ amount: 1e12 }, GROUPS).amount).toBeUndefined();
    expect(sanitizeSlots({ groupName: 'goa trip' }, GROUPS)).toMatchObject({
      groupId: 'g1',
      groupName: 'Goa Trip',
    });
  });
});

describe('helpers', () => {
  it('parses money words and skips times/dates', () => {
    expect(parseAmount('5k on shopping')).toBe(5000);
    expect(parseAmount('1.5 lakh car')).toBe(150000);
    expect(parseAmount('call at 7 pm')).toBeUndefined();
    expect(parseAmount('due on 15th')).toBeUndefined();
  });

  it('keeps past dates in the past', () => {
    expect(pastDate('kal 200 chai', TODAY)).toBe('2026-12-09');
    expect(pastDate('3 dec', TODAY)).toBe('2026-12-03');
    expect(pastDate('20 dec', TODAY)).toBe('2025-12-20');
  });

  it('clamps day 31 to the last day of next month', () => {
    expect(nextDayOfMonth('2027-01-31', 31)).toBe('2027-01-31');
    expect(nextDayOfMonth('2027-02-01', 31)).toBe('2027-02-28');
  });
});
