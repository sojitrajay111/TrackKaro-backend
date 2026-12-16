import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

import { TASK_PRIORITIES, TASK_SCOPES, TaskPriority, TaskScope } from '../schemas/task.schema';
import { IsDateKey } from '@/common/validators/is-date-key.decorator';

export class CreateTaskDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  title!: string;

  @IsDateKey()
  dueDate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  dueTime?: string;

  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: TaskPriority;

  @IsOptional()
  @IsIn(TASK_SCOPES)
  scope?: TaskScope;
}
