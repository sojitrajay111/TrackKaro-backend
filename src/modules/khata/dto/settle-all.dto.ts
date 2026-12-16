import { IsString, MaxLength, MinLength } from 'class-validator';

export class SettleAllDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  personName!: string;
}
