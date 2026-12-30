import { Body, Controller, Delete, Get, Headers, Param, Post, Put, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { Public } from './public.decorator';
import { CurrentUser } from './current-user.decorator';
import { AuthService } from './auth.service';
import { parseBody } from '../common/http';
import { AppPrincipal } from '../database/database.service';

const registerSchema = z.object({ email: z.string().trim().email().max(254), password: z.string().min(12).max(128), displayName: z.string().trim().min(2).max(120) });
const loginSchema = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) });
const emailSchema = z.object({ email: z.string().trim().email().max(254) });
const tokenSchema = z.object({ token: z.string().min(40).max(64) });
const resetSchema = z.object({ token: z.string().min(40).max(64), newPassword: z.string().min(12).max(128) });
const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12).max(128) });

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  @Public()
  async register(@Body() body: unknown) {
    return this.auth.register(parseBody(registerSchema, body));
  }

  @Post('staging-demo-session')
  @Public()
  async stagingDemoSession() {
    if (process.env.APP_ENV !== 'staging' || process.env.STAGING_TEST_ACCOUNTS_ENABLED !== 'true') {
      throw new ServiceUnavailableException({ code: 'STAGING_DEMO_DISABLED', message: 'Staging demo access is disabled.' });
    }
    const password = process.env.STAGING_TEST_ACCOUNTS_PASSWORD;
    if (!password) {
      throw new ServiceUnavailableException({ code: 'STAGING_DEMO_NOT_CONFIGURED', message: 'Staging demo access is not configured.' });
    }
    const session = await this.auth.login({ email: 'manufacturer.admin@fibratrace.test', password });
    return { ...session, user: { id: session.user.id, email: session.user.email, displayName: session.user.displayName, platformRole: session.user.platformRole }, tokenType: 'Bearer' as const };
  }

  @Post('login')
  @Public()
  async login(@Body() body: unknown) {
    const session = await this.auth.login(parseBody(loginSchema, body));
    return { ...session, user: { id: session.user.id, email: session.user.email, displayName: session.user.displayName, platformRole: session.user.platformRole }, tokenType: 'Bearer' as const };
  }

  @Post('verify-email')
  @Public()
  async verifyEmail(@Body() body: unknown) {
    const session = await this.auth.verifyEmail(parseBody(tokenSchema, body).token);
    return { ...session, user: { id: session.user.id, email: session.user.email, displayName: session.user.displayName, platformRole: session.user.platformRole }, tokenType: 'Bearer' as const };
  }

  @Post('resend-verification')
  @Public()
  async resendVerification(@Body() body: unknown) {
    await this.auth.resendVerification(parseBody(emailSchema, body).email);
    return { accepted: true, message: 'If the account needs verification, an email will be sent.' };
  }

  @Post('password-reset/request')
  @Public()
  async requestPasswordReset(@Body() body: unknown) {
    await this.auth.requestPasswordReset(parseBody(emailSchema, body).email);
    return { accepted: true, message: 'If an eligible account exists, password reset instructions will be sent.' };
  }

  @Post('password-reset/complete')
  @Public()
  async resetPassword(@Body() body: unknown) {
    const input = parseBody(resetSchema, body);
    await this.auth.resetPassword(input.token, input.newPassword);
    return { reset: true };
  }

  @Put('password')
  async changePassword(@CurrentUser() user: AppPrincipal, @Body() body: unknown) {
    const input = parseBody(changePasswordSchema, body);
    await this.auth.changePassword(user.id, input.currentPassword, input.newPassword);
    return { changed: true, sessionsRevoked: true };
  }

  @Get('sessions')
  async listSessions(@CurrentUser() user: AppPrincipal, @Headers('authorization') authorization?: string) {
    const token = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1] ?? '';
    return this.auth.listSessions(user.id, token);
  }

  @Delete('sessions/:sessionId')
  async revokeSession(@CurrentUser() user: AppPrincipal, @Param('sessionId') sessionId: string) {
    await this.auth.revokeSession(user.id, sessionId);
    return { revoked: true };
  }

  @Post('logout')
  async logout(@Headers('authorization') authorization?: string) {
    const token = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1];
    if (token) await this.auth.logout(token);
    return { authenticated: false };
  }
}
