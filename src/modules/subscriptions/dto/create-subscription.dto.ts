import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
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

export class CreateSubscriptionDto {
  @IsString()
  @MinLength(1)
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

  @IsISO8601({ strict: false })
  nextBillingDate!: string;

  @IsString()
  icon!: string;

  @IsOptional()
  @IsBoolean()
  isRedundant?: boolean;

  @IsOptional()
  @IsString()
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
