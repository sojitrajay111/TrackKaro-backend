import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class JoinGroupDto {
  @IsString()
  @MinLength(4)
  @MaxLength(20)
  inviteCode!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  memberId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  memberName?: string;
}
