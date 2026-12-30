import { IsBoolean, IsOptional } from 'class-validator';

export class LeaveGroupDto {
  /** Leave even though the balance isn't zero. Sent only after the person confirms it. */
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
