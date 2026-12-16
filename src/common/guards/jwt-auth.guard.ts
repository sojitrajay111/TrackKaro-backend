import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';

import { IS_PUBLIC_KEY } from '@/common/decorators/public.decorator';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      // Public routes still see who is calling when a token is sent (e.g. deal search links the
      // search to the user); a missing, bad or expired token just means "anonymous" here.
      const req = context.switchToHttp().getRequest<{ headers?: Record<string, unknown> }>();
      if (req?.headers?.authorization) {
        try {
          await super.canActivate(context);
        } catch {
          // anonymous
        }
      }
      return true;
    }

    return (await super.canActivate(context)) as boolean;
  }
}
