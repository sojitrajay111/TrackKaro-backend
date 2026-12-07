import { IsIn, IsISO8601, IsOptional, IsString, Matches, MinLength, ValidateIf } from 'class-validator';

import {
  TASK_PRIORITIES,
  TASK_SCOPES,
  TASK_STATUSES,
  TaskPriority,
  TaskScope,
  TaskStatus,
} from '../schemas/task.schema';

export class UpdateTaskDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  title?: string;

  @IsOptional()
  @IsISO8601({ strict: false })
  dueDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  dueTime?: string | null;

  @IsOptional()
  @IsIn(TASK_STATUSES)
  status?: TaskStatus;

  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: TaskPriority;

  @IsOptional()
  @IsIn(TASK_SCOPES)
  scope?: TaskScope;
}
