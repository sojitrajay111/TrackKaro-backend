import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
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
import {
  PAYMENT_METHODS,
  PaymentMethod,
  TRANSACTION_SCOPES,
  TRANSACTION_TYPES,
  TransactionType,
} from '../schemas/transaction.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

export class CreateTransactionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  merchant!: string;

  /** Rupees — converted to integer paise at the service boundary. */
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  amount!: number;

  @IsIn(TRANSACTION_TYPES)
  type!: TransactionType;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_CATEGORY_LENGTH)
  category!: CategoryName;

  @IsDateKey()
  date!: string;

  @IsIn(PAYMENT_METHODS)
  paymentMethod!: PaymentMethod;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(20)
  people?: string[];

  @IsOptional()
  @IsIn(TRANSACTION_SCOPES)
  scope?: (typeof TRANSACTION_SCOPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
