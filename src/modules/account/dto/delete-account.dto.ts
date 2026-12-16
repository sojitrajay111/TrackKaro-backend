import { IsString, MaxLength, MinLength } from 'class-validator';

export class DeleteAccountDto {
  /** The current password, asked again before the account is deleted for good. */
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}
