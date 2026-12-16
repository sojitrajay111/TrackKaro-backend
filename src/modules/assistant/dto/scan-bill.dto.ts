import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class ScanBillDto {
  @IsString()
  @MinLength(20)
  imageBase64!: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  mimeType?: string;
}
