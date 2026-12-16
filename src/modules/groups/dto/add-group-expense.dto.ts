import { Type } from 'class-transformer';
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
  ValidateNested,
} from 'class-validator';

import { GROUP_SPLIT_TYPES, GroupSplitType } from '../schemas/group-expense.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

class GroupSplitInputDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  memberName!: string;

  /** Rupees — converted to integer paise at the service boundary. */
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  amount!: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(99)
  shares?: number;
}

export class AddGroupExpenseDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  title!: string;

  /** Rupees — converted to integer paise at the service boundary. */
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  totalAmount!: number;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  paidBy!: string;

  @IsDateKey()
  date!: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GroupSplitInputDto)
  @ArrayMaxSize(50)
  splits!: GroupSplitInputDto[];

  @IsOptional()
  @IsIn(GROUP_SPLIT_TYPES)
  splitType?: GroupSplitType;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
