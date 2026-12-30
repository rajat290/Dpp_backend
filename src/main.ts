import 'reflect-metadata';
import { config } from 'dotenv';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/http-exception.filter';

config({ path: resolve(process.cwd(), '.env.local'), override: false });
config({ path: resolve(process.cwd(), '.env'), override: false });

async function bootstrap() {
  if (process.env.NODE_ENV === 'production') {
    const appOrigin = process.env.APP_BASE_URL;
    const emailEndpoint = process.env.EMAIL_DELIVERY_URL;
    const emailToken = process.env.EMAIL_DELIVERY_TOKEN;
    if (!appOrigin || new URL(appOrigin).protocol !== 'https:') {
      throw new Error('Production requires APP_BASE_URL with an HTTPS origin.');
    }
    // Email is an optional integration during initial production rollout. When it is
    // not configured, EmailDeliveryService returns a controlled 503 only for email
    // actions; core API/workspace functionality must still start normally.
    if (emailEndpoint || emailToken) {
      if (!emailEndpoint || !emailToken || new URL(emailEndpoint).protocol !== 'https:') {
        throw new Error('Configure both EMAIL_DELIVERY_URL (HTTPS) and EMAIL_DELIVERY_TOKEN, or leave both unset.');
      }
    }
  }
  const app = await NestFactory.create(AppModule, { cors: false });
  // Render terminates TLS/proxies requests and forwards the client address.
  // Trust the single platform proxy so express-rate-limit can safely read X-Forwarded-For.
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new HttpExceptionFilter());
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.enableCors({
    origin: (process.env.API_CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((item) => item.trim()),
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  });
  app.use('/api/v1/auth/login', rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1/auth/register', rateLimit({ windowMs: 60 * 60_000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1/auth/resend-verification', rateLimit({ windowMs: 60 * 60_000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1/auth/password-reset/request', rateLimit({ windowMs: 60 * 60_000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1/auth/password-reset/complete', rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1/auth/verify-email', rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.enableShutdownHooks();
  const port = Number(process.env.PORT || process.env.API_PORT || 4000);
  const host = process.env.API_HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  await app.listen(port, host);
  process.stdout.write(`DPP API listening at http://${host}:${port}/api/v1\n`);
}

bootstrap().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'API startup failed'}\n`);
  process.exit(1);
});
