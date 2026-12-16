import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { GROUP_CATEGORIES, GroupCategory } from '../schemas/expense-group.schema';

class GroupMemberInputDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;
}

export class UpdateGroupDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn(GROUP_CATEGORIES)
  category?: GroupCategory;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GroupMemberInputDto)
  @ArrayMaxSize(50)
  members?: GroupMemberInputDto[];

  @IsOptional()
  @IsBoolean()
  simplifyDebts?: boolean;
}
