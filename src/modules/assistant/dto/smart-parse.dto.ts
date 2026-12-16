import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class SmartParseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  text!: string;

  @IsOptional()
  @IsIn(['expense', 'khata'])
  mode?: 'expense' | 'khata';

  @IsOptional()
  @IsBoolean()
  autoSave?: boolean;
}
