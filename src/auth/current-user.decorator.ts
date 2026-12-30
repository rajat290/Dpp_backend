import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AppPrincipal } from '../database/database.service';

export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext): AppPrincipal => {
  return context.switchToHttp().getRequest<{ user: AppPrincipal }>().user;
});
