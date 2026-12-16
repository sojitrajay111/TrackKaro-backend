import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';

import { AppConfig } from '@/config/configuration';

/**
 * For scheduled-job routes (marked `@Public()` so no user JWT is needed). Vercel Cron sends
 * `Authorization: Bearer <CRON_SECRET>`; anything else is refused. With no CRON_SECRET set,
 * every call is refused, so a missing env var can never leave the route open.
 */
@Injectable()
export class CronSecretGuard implements CanActivate {
  constructor(private readonly config: ConfigService<AppConfig>) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.config.get('cronSecret', { infer: true }) ?? '';
    const header: unknown = context.switchToHttp().getRequest().headers?.authorization;
    const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';

    if (!secret || !given || !sameSecret(given, secret)) {
      throw new UnauthorizedException('Invalid cron secret');
    }
    return true;
  }
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
