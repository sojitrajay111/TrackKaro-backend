import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { IsDateKey } from './is-date-key.decorator';

class Dto {
  @IsDateKey()
  date!: string;
}

const check = (date: unknown) => {
  const dto = plainToInstance(Dto, { date });
  return { ok: validateSync(dto).length === 0, value: dto.date };
};

describe('IsDateKey', () => {
  it('accepts a real YYYY-MM-DD day', () => {
    expect(check('2026-12-16')).toEqual({ ok: true, value: '2026-12-16' });
  });

  it('cuts a full timestamp from an older client down to its date', () => {
    expect(check('2026-12-16T10:30:00.000Z')).toEqual({ ok: true, value: '2026-12-16' });
  });

  it.each(['2026-02-31', '16-12-2026', '2026-1-5', 'yesterday', '', 20261216, { $ne: 'x' }])(
    'rejects %p',
    (value) => {
      expect(check(value).ok).toBe(false);
    },
  );
});
