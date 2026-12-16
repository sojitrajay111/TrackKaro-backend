import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { MAX_CATEGORY_LENGTH } from '@/common/constants/categories';

export class CustomCategoryDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_CATEGORY_LENGTH)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(48)
  icon?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  color?: string;
}

export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @IsIn(['male', 'female', 'other', 'unspecified'])
  gender?: 'male' | 'female' | 'other' | 'unspecified';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => CustomCategoryDto)
  customCategories?: CustomCategoryDto[];
}
