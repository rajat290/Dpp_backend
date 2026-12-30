import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ZodError, ZodType } from 'zod';

export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const fields = Object.fromEntries(result.error.issues.map((issue) => [issue.path.join('.') || 'body', issue.message]));
  throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Check the submitted fields.', fields });
}

export function notFound(): never {
  throw new NotFoundException({ code: 'NOT_FOUND', message: 'The requested record was not found.' });
}

export function forbidden(): never {
  throw new ForbiddenException({ code: 'FORBIDDEN', message: 'You do not have permission to perform this action.' });
}

export function safeDatabaseError(error: unknown): never {
  const value = error as { code?: string; constraint?: string };
  if (value?.code === '23505') throw new ConflictException({ code: 'CONFLICT', message: 'A record with those details already exists.' });
  if (value?.code === '23503' || value?.code === '23514' || value?.code === '22P02') {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'The record references invalid or incompatible data.' });
  }
  if (value?.code === '42501') throw new ForbiddenException({ code: 'FORBIDDEN', message: 'You do not have permission to perform this action.' });
  throw error;
}

export function zodIssues(error: ZodError) {
  return Object.fromEntries(error.issues.map((issue) => [issue.path.join('.') || 'body', issue.message]));
}
