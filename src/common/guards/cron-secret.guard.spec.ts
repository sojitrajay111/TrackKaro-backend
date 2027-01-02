import { ExecutionContext, UnauthorizedException } from '@nestjs/common';

import { CronSecretGuard } from './cron-secret.guard';
import { shouldAlertPriceDrop } from '@/modules/deals/deals.service';

function guardWith(secret: string) {
  const config = { get: jest.fn().mockReturnValue(secret) };
  return new CronSecretGuard(config as any);
}

function ctx(authorization?: string): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers: { authorization } }) }),
  } as unknown as ExecutionContext;
}

describe('CronSecretGuard', () => {
  it('lets the right Bearer secret through', () => {
    expect(guardWith('s3cret-value').canActivate(ctx('Bearer s3cret-value'))).toBe(true);
  });

  it('refuses a missing or wrong secret', () => {
    const guard = guardWith('s3cret-value');
    expect(() => guard.canActivate(ctx())).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx('Bearer nope'))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx('s3cret-value'))).toThrow(UnauthorizedException);
  });

  it('refuses everything when CRON_SECRET is not configured', () => {
    expect(() => guardWith('').canActivate(ctx('Bearer '))).toThrow(UnauthorizedException);
    expect(() => guardWith('').canActivate(ctx('Bearer anything'))).toThrow(UnauthorizedException);
  });
});

describe('shouldAlertPriceDrop', () => {
  const base = { tracked: true, currentPriceMinor: 900, targetPriceMinor: 1000 };

  it('alerts the first time the price is at or below target', () => {
    expect(shouldAlertPriceDrop(base)).toBe(true);
    expect(shouldAlertPriceDrop({ ...base, currentPriceMinor: 1000 })).toBe(true);
  });

  it('does not alert twice at the same price, but does on a further drop', () => {
    expect(shouldAlertPriceDrop({ ...base, lastAlertedPriceMinor: 900 })).toBe(false);
    expect(
      shouldAlertPriceDrop({ ...base, currentPriceMinor: 850, lastAlertedPriceMinor: 900 }),
    ).toBe(true);
  });

  it('does not alert when tracking just started at the current price', () => {
    expect(
      shouldAlertPriceDrop({ ...base, currentPriceMinor: 1000, lastAlertedPriceMinor: 1000 }),
    ).toBe(false);
  });

  it('does not alert above target or when untracked', () => {
    expect(shouldAlertPriceDrop({ ...base, currentPriceMinor: 1100 })).toBe(false);
    expect(shouldAlertPriceDrop({ ...base, tracked: false })).toBe(false);
  });
});
