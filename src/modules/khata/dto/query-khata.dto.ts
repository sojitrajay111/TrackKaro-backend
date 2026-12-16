import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

import { KHATA_STATUSES, KhataStatus } from '../schemas/khata-entry.schema';

/** GET /khata query. Validated so `?status[$ne]=x` or `?limit=abc` can't reach the database. */
export class QueryKhataDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @IsIn(KHATA_STATUSES)
  status?: KhataStatus;
}
