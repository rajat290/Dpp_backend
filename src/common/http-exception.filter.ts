import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<{ status: (status: number) => { json: (body: unknown) => void } }>();
    const request = http.getRequest<{ id?: string; method?: string; originalUrl?: string; url?: string }>();
    const requestId = request.id ?? randomUUID();
    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const raw = exception instanceof HttpException ? exception.getResponse() : null;
    const details = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
    const code = typeof details.code === 'string' ? details.code : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : status === 409 ? 'CONFLICT' : status === 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
    const message = typeof details.message === 'string' ? details.message : status < 500 ? String(raw ?? 'Request rejected.') : 'An unexpected error occurred.';

    // Keep detailed diagnostics in server logs only; never expose stack traces to clients.
    if (status >= 500) {
      const error = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(JSON.stringify({
        event: 'http.unhandled_exception',
        requestId,
        method: request.method,
        path: request.originalUrl ?? request.url,
        status,
        errorName: error.name,
        errorMessage: error.message,
        stack: error.stack,
      }));
    }

    response.status(status).json({ error: { code, message, ...(details.fields ? { fields: details.fields } : {}), requestId } });
  }
}
