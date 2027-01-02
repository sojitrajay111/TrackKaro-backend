import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

import { UsersService } from '@/modules/users/users.service';

/**
 * Lets in only accounts marked `isAdmin`, which nothing in the API can set: only the seed script
 * (`npm run seed:admin`), run by someone with database access. The mark is read from the database
 * on every call, never trusted from the token, so removing it works at once.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly usersService: UsersService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const userId: unknown = context.switchToHttp().getRequest().user?.userId;
    const user = typeof userId === 'string' ? await this.usersService.findById(userId) : null;
    if (user?.isAdmin !== true) throw new ForbiddenException();
    return true;
  }
}
