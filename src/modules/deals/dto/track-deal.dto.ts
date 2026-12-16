import { IsNumber, IsOptional, Max, Min } from 'class-validator';

export class TrackDealDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  targetPrice?: number;
}
