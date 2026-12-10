import { Type } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { VOICE_INTENTS, VoiceIntent } from '../types';

/** The earlier turn, when the app asked a follow-up question ("On what?"). */
export class VoiceIntentPreviousDto {
  @IsIn(VOICE_INTENTS)
  intent!: VoiceIntent;

  /** Re-validated server-side field by field; never trusted as-is. */
  @IsObject()
  slots!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  askedFor?: string;
}

export class VoiceIntentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  text!: string;

  /** The user's local date (the server's UTC date can be a day off in India). */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  today?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => VoiceIntentPreviousDto)
  previous?: VoiceIntentPreviousDto;
}
