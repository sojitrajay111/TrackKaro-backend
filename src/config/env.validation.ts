import { Type, plainToInstance } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  validateSync,
} from 'class-validator';

class EnvironmentVariables {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(65535)
  PORT = 4000;

  @IsString()
  MONGO_URI!: string;

  // An empty secret would let anyone sign valid tokens, so require a real one.
  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_SECRET!: string;

  @IsString()
  JWT_ACCESS_TTL = '15m';

  @IsString()
  @IsNotEmpty()
  JWT_REFRESH_SECRET!: string;

  @IsString()
  JWT_REFRESH_TTL = '30d';

  @IsString()
  CORS_ORIGINS = '';

  /** Comma-separated emails that may open the admin page. Unset = nobody. */
  @IsOptional()
  @IsString()
  ADMIN_EMAILS?: string;

  @IsOptional()
  @IsString()
  GEMINI_API_KEY?: string;

  @IsOptional()
  @IsString()
  OPENAI_API_KEY?: string;

  @IsOptional()
  @IsString()
  EMAIL_USER?: string;

  @IsOptional()
  @IsString()
  EMAIL_PASSCODE?: string;

  @IsOptional()
  @IsIn(['provider', 'legacy'])
  DEALS_ENGINE_MODE?: string;

  @IsOptional()
  @IsString()
  CUELINKS_API_KEY?: string;

  @IsOptional()
  @IsString()
  CUELINKS_CHANNEL_ID?: string;

  @IsOptional()
  @IsString()
  CUELINKS_AFFILIATE_LINKS?: string;

  @IsOptional()
  @IsString()
  RAPIDAPI_KEY?: string;

  @IsOptional()
  @IsString()
  FIREBASE_PROJECT_ID?: string;

  @IsOptional()
  @IsString()
  FIREBASE_CLIENT_EMAIL?: string;

  @IsOptional()
  @IsString()
  FIREBASE_PRIVATE_KEY?: string;

  /** Vercel Cron sends it as a Bearer token; without it /deals/check-tracked refuses every call. */
  @IsOptional()
  @IsString()
  CRON_SECRET?: string;
}

/** Validates process.env at bootstrap so a misconfigured deploy fails fast instead of at first request. */
export function validate(config: Record<string, unknown>) {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    throw new Error(`Config validation error: ${errors.toString()}`);
  }
  return validated;
}
