import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { MAX_CATEGORY_LENGTH } from '@/common/constants/categories';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

const blankToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class SplitFriendDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  personName!: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** This friend's share, in rupees. */
  @IsNumber()
  @Min(0.01)
  @Max(100_000_000)
  amount!: number;
}

/** One expense split with khata contacts, no group needed. */
export class SplitWithFriendsDto {
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsNumber()
  @Min(0.01)
  @Max(100_000_000)
  totalAmount!: number;

  @IsDateKey()
  date!: string;

  /** Everyone except the caller. The caller's share is whatever is left of the total. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => SplitFriendDto)
  friends!: SplitFriendDto[];

  /** Which friend paid. Left out when the caller paid. */
  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(100)
  paidBy?: string;

  /** Set to also add the caller's own share to their spending, under this category. */
  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(MAX_CATEGORY_LENGTH)
  spendingCategory?: string;
}
