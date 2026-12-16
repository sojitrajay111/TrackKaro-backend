import { reconcileSplitsToTotal } from './groups.service';

const s = (memberName: string, amountMinor: number) => ({ memberName, amountMinor });
const sum = (rows: { amountMinor: number }[]) => rows.reduce((a, r) => a + r.amountMinor, 0);

describe('reconcileSplitsToTotal', () => {
  it('gives leftover paise to the payer so splits add up exactly', () => {
    // ₹100 three ways, each rounded to ₹33.33: 1 paisa short.
    const out = reconcileSplitsToTotal([s('A', 3333), s('B', 3333), s('C', 3333)], 10000, 'B');
    expect(out.map((r) => r.amountMinor)).toEqual([3333, 3334, 3333]);
    expect(sum(out)).toBe(10000);
  });

  it('takes an excess off the payer', () => {
    const out = reconcileSplitsToTotal([s('A', 3334), s('B', 3334), s('C', 3334)], 10000, 'A');
    expect(out.map((r) => r.amountMinor)).toEqual([3332, 3334, 3334]);
  });

  it('uses the largest share when the payer has none', () => {
    const out = reconcileSplitsToTotal([s('A', 2000), s('B', 7999)], 10000, 'Z');
    expect(out.map((r) => r.amountMinor)).toEqual([2000, 8000]);
  });

  it('leaves exact splits untouched', () => {
    const splits = [s('A', 5000), s('B', 5000)];
    expect(reconcileSplitsToTotal(splits, 10000, 'A')).toBe(splits);
  });

  it('never makes a share negative', () => {
    const out = reconcileSplitsToTotal([s('A', 0), s('B', 10050)], 10000, 'A');
    expect(out.map((r) => r.amountMinor)).toEqual([0, 10000]);
  });
});
