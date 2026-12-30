import { SetMetadata } from '@nestjs/common';
export const IS_PUBLIC = 'isPublicRoute';
export const Public = () => SetMetadata(IS_PUBLIC, true);
