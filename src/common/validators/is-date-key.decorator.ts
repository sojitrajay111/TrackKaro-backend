import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  Matches,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

@ValidatorConstraint({ name: 'isRealDate' })
class IsRealDateConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string' || !DATE_KEY.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }

  defaultMessage(): string {
    return '$property must be a real date in YYYY-MM-DD format';
  }
}

/**
 * A calendar day as "YYYY-MM-DD", the format every date range filter and month prefix match
 * relies on. A full ISO timestamp (an older client) is cut to its date part rather than
 * rejected; anything else, or an impossible day like 2026-02-31, fails validation.
 */
export function IsDateKey(): PropertyDecorator {
  return applyDecorators(
    Transform(({ value }) =>
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? value.slice(0, 10) : value,
    ),
    Matches(DATE_KEY, { message: '$property must be in YYYY-MM-DD format' }),
    Validate(IsRealDateConstraint),
  );
}
