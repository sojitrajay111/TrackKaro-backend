import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { CategoryName, MAX_CATEGORY_LENGTH } from '@/common/constants/categories';
import { BILLING_CYCLES, BillingCycle } from '../schemas/subscription.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

export class CreateSubscriptionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_CATEGORY_LENGTH)
  category!: CategoryName;

  /** Rupees — converted to integer paise at the service boundary. */
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  amount!: number;

  @IsIn(BILLING_CYCLES)
  billingCycle!: BillingCycle;

  @IsDateKey()
  nextBillingDate!: string;

  @IsString()
  @MaxLength(50)
  icon!: string;

  @IsOptional()
  @IsBoolean()
  isRedundant?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  redundancyReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  autoPayMethod?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(30)
  remindBeforeDays?: number;
}
