import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { KHATA_STATUSES, KHATA_TYPES, KhataStatus, KhataType } from '../schemas/khata-entry.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

export class CreateKhataEntryDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  personName!: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** Rupees — converted to integer paise at the service boundary. */
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  amount!: number;

  @IsIn(KHATA_TYPES)
  type!: KhataType;

  @IsDateKey()
  date!: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsDateKey()
  dueDate?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsIn(KHATA_STATUSES)
  status?: KhataStatus;
}
