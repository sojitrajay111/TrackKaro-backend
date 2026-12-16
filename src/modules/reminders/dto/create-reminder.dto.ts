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
import { REMINDER_FREQUENCIES, ReminderFrequency } from '../schemas/bill-reminder.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

export class CreateReminderDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  title!: string;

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

  @IsDateKey()
  dueDate!: string;

  @IsDateKey()
  reminderDate!: string;

  @IsIn(REMINDER_FREQUENCIES)
  frequency!: ReminderFrequency;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsIn(['Personal', 'Work', 'Family'])
  scope?: 'Personal' | 'Work' | 'Family';

  @IsOptional()
  @IsBoolean()
  localAlert?: boolean;

  @IsOptional()
  @IsBoolean()
  autoRoll?: boolean;
}
