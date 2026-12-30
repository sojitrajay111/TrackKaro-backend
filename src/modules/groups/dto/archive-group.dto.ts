import { IsBoolean } from 'class-validator';

export class ArchiveGroupDto {
  @IsBoolean()
  archived!: boolean;
}
