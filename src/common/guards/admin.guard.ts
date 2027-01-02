import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppConfig } from '@/config/configuration';
import { UsersService } from '@/modules/users/users.service';

/** Sent in the error body so the website can tell its own admin what to do next. */
export const ADMIN_EMAIL_UNPROVEN = 'ADMIN_EMAIL_UNPROVEN';

/**
 * Lets in only accounts whose email is in ADMIN_EMAILS. With that unset, nobody gets in.
 *
 * Sign-up doesn't check that an email belongs to the person using it, so the address alone proves
 * nothing: someone else could register it first. The account must also have been through the
 * emailed password-reset code once (`emailProvenAt`), which only the inbox owner can do.
 * The user is read from the database on every call, never trusted from the token.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService<AppConfig>,
    private readonly usersService: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const userId: unknown = context.switchToHttp().getRequest().user?.userId;
    const admins = this.config.get('adminEmails', { infer: true }) ?? [];
    if (typeof userId !== 'string' || admins.length === 0) throw new ForbiddenException();

    const user = await this.usersService.findById(userId);
    if (!user || !admins.includes(user.email)) throw new ForbiddenException();
    if (!user.emailProvenAt) throw new ForbiddenException(ADMIN_EMAIL_UNPROVEN);
    return true;
  }
}
