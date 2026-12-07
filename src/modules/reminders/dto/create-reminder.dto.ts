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
import { REMINDER_FREQUENCIES, ReminderFrequency } from '../schemas/bill-reminder.schema';

export class CreateReminderDto {
  @IsString()
  @MinLength(1)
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

  @IsISO8601({ strict: false })
  dueDate!: string;

  @IsISO8601({ strict: false })
  reminderDate!: string;

  @IsIn(REMINDER_FREQUENCIES)
  frequency!: ReminderFrequency;

  @IsOptional()
  @IsString()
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
