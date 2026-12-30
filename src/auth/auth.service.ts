import { Injectable, UnauthorizedException, ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { DatabaseService, AppPrincipal } from '../database/database.service';
import { EmailDeliveryService } from './email-delivery.service';

function deriveScrypt(password: string, salt: Buffer, keyLength: number, options: { N: number; r: number; p: number; maxmem: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACTION_TOKEN_TTL_MS = 30 * 60 * 1000;
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 128;
type CredentialRow = { user_id: string; password_hash: string; failed_attempts: number; locked_until: Date | null; email: string; display_name: string | null; platform_role: AppPrincipal['platformRole']; status: string; email_verified_at: Date | null };

@Injectable()
export class AuthService {
  constructor(private readonly db: DatabaseService, private readonly email: EmailDeliveryService) {}

  private async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const derived = await deriveScrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    return `scrypt$32768$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
  }

  private async verifyPassword(password: string, encoded: string): Promise<boolean> {
    const [algorithm, n, r, p, saltText, hashText, extra] = encoded.split('$');
    if (algorithm !== 'scrypt' || n !== '32768' || r !== '8' || p !== '1' || !saltText || !hashText || extra !== undefined) return false;
    try {
      const salt = Buffer.from(saltText, 'base64url');
      const expected = Buffer.from(hashText, 'base64url');
      if (salt.length !== 16 || expected.length !== 64) return false;
      const actual = await deriveScrypt(password, salt, expected.length, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
      return timingSafeEqual(actual, expected);
    } catch { return false; }
  }

  private tokenHash(token: string): Buffer { return createHash('sha256').update(token, 'utf8').digest(); }

  private appBaseUrl(): string {
    const value = process.env.APP_BASE_URL || 'http://localhost:3000';
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && url.protocol === 'http:')) {
      throw new BadRequestException('APP_BASE_URL must use HTTPS in production.');
    }
    return url.toString().replace(/\/$/, '');
  }

  private async sendActionToken(userId: string, email: string, purpose: 'verify_email' | 'reset_password'): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ACTION_TOKEN_TTL_MS);
    await this.db.transaction(userId, null, async (client) => {
      await client.query('UPDATE auth_action_tokens SET consumed_at=now() WHERE user_id=$1 AND purpose=$2 AND consumed_at IS NULL', [userId, purpose]);
      await client.query(
        'INSERT INTO auth_action_tokens(user_id,purpose,token_hash,expires_at) VALUES ($1,$2,$3,$4)',
        [userId, purpose, this.tokenHash(token), expiresAt],
      );
    });
    const route = purpose === 'verify_email' ? '/verify-email' : '/reset-password';
    const actionUrl = `${this.appBaseUrl()}${route}?token=${encodeURIComponent(token)}`;
    await this.email.send({
      to: email,
      subject: purpose === 'verify_email' ? 'Verify your FibraTrace account' : 'Reset your FibraTrace password',
      text: purpose === 'verify_email'
        ? `Verify your FibraTrace email address by opening this one-time link: ${actionUrl}\nThis link expires in 30 minutes. If you did not create this account, ignore this email.`
        : `Reset your FibraTrace password using this one-time link: ${actionUrl}\nThis link expires in 30 minutes. If you did not request this, ignore this email.`,
    });
  }

  private async sendActionTokenWithoutAccountDisclosure(
    userId: string,
    email: string,
    purpose: 'verify_email' | 'reset_password',
  ): Promise<void> {
    try {
      await this.sendActionToken(userId, email, purpose);
    } catch {
      // Do not reveal account existence or delivery-provider state through recovery endpoints.
      // The caller can safely retry; never log recipient addresses or one-time token URLs.
      process.stderr.write('[auth] outbound account-action email delivery failed.\n');
    }
  }

  private async issueSession(userId: string): Promise<{ accessToken: string; expiresAt: string; user: AppPrincipal }> {
    const accessToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const user = await this.db.transaction(userId, null, async (client) => {
      const result = await client.query<AppPrincipal & { status: string; email_verified_at: Date | null }>(
        `SELECT id,issuer,subject,email,display_name AS "displayName",platform_role AS "platformRole",status,email_verified_at
         FROM app_users WHERE id=$1`, [userId],
      );
      const row = result.rows[0];
      if (!row || row.status !== 'active' || !row.email_verified_at) throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'This account is unavailable or its email is not verified.' });
      await client.query('INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES ($1,$2,$3)', [userId, this.tokenHash(accessToken), expiresAt]);
      await client.query('UPDATE app_users SET last_seen_at=now() WHERE id=$1', [userId]);
      const { status: _status, email_verified_at: _verified, ...principal } = row;
      return principal;
    });
    return { accessToken, expiresAt: expiresAt.toISOString(), user };
  }

  async register(input: { email: string; password: string; displayName: string }) {
    const email = input.email.trim().toLowerCase();
    const displayName = input.displayName.trim();
    if (input.password.length < PASSWORD_MIN || input.password.length > PASSWORD_MAX) throw new BadRequestException({ code: 'PASSWORD_POLICY', message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.` });
    if (displayName.length < 2 || displayName.length > 120) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Enter a name between 2 and 120 characters.' });
    const passwordHash = await this.hashPassword(input.password);
    const userId = randomUUID();
    try {
      await this.db.transaction(userId, null, async (client) => {
        await client.query(`INSERT INTO app_users(id,issuer,subject,email,display_name) VALUES ($1,'dpp-native',$2,$3,$4)`, [userId, email, email, displayName]);
        await client.query('INSERT INTO auth_credentials(user_id,email_normalized,password_hash) VALUES ($1,$2,$3)', [userId, email, passwordHash]);
      });
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') throw new ConflictException({ code: 'EMAIL_ALREADY_REGISTERED', message: 'An account with this email already exists.' });
      throw error;
    }
    await this.sendActionToken(userId, email, 'verify_email');
    return { verificationRequired: true, email };
  }

  async resendVerification(emailInput: string): Promise<void> {
    const email = emailInput.trim().toLowerCase();
    const account = await this.db.transaction(null, null, async (client) => {
      const credential = await client.query<{ user_id: string }>(
        'SELECT user_id FROM auth_credentials WHERE lower(email_normalized)=lower($1) LIMIT 1', [email],
      );
      const userId = credential.rows[0]?.user_id;
      if (!userId) return null;
      await client.query("SELECT set_config('app.user_id',$1,true)", [userId]);
      const result = await client.query<{ id: string; email: string; email_verified_at: Date | null }>(
        "SELECT id,email,email_verified_at FROM app_users WHERE id=$1 AND issuer='dpp-native' AND status='active' LIMIT 1", [userId],
      );
      return result.rows[0] ?? null;
    });
    if (account && !account.email_verified_at) await this.sendActionTokenWithoutAccountDisclosure(account.id, account.email, 'verify_email');
  }

  async verifyEmail(token: string) {
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This verification link is invalid or expired.' });
    const userId = await this.db.transaction(null, null, async (client) => {
      const result = await client.query<{ user_id: string }>(
        `SELECT user_id FROM auth_action_tokens WHERE token_hash=$1 AND purpose='verify_email' AND consumed_at IS NULL AND expires_at>now() LIMIT 1`,
        [this.tokenHash(token)],
      );
      const id = result.rows[0]?.user_id;
      if (!id) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This verification link is invalid or expired.' });
      await client.query("SELECT set_config('app.user_id',$1,true)", [id]);
      const consumed = await client.query(`UPDATE auth_action_tokens SET consumed_at=now() WHERE token_hash=$1 AND purpose='verify_email' AND consumed_at IS NULL AND expires_at>now() RETURNING id`, [this.tokenHash(token)]);
      if (!consumed.rowCount) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This verification link is invalid or expired.' });
      await client.query('UPDATE app_users SET email_verified_at=now(),updated_at=now() WHERE id=$1 AND status=\'active\'', [id]);
      return id;
    });
    return this.issueSession(userId);
  }

  async login(input: { email: string; password: string }) {
    const email = input.email.trim().toLowerCase();
    const credential = await this.db.transaction(null, null, async (client) => {
      const result = await client.query<Omit<CredentialRow, 'email' | 'display_name' | 'platform_role' | 'status' | 'email_verified_at'>>(
        'SELECT user_id,password_hash,failed_attempts,locked_until FROM auth_credentials WHERE lower(email_normalized)=lower($1)', [email],
      );
      const row = result.rows[0];
      if (!row) return null;
      await client.query("SELECT set_config('app.user_id',$1,true)", [row.user_id]);
      const user = await client.query<{ email: string; display_name: string | null; platform_role: AppPrincipal['platformRole']; status: string; email_verified_at: Date | null }>(
        'SELECT email,display_name,platform_role,status,email_verified_at FROM app_users WHERE id=$1', [row.user_id],
      );
      if (!user.rows[0]) return null;
      return { ...row, ...user.rows[0] };
    });
    const dummyHash = 'scrypt$32768$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const matches = await this.verifyPassword(input.password, credential?.password_hash ?? dummyHash);
    const locked = Boolean(credential?.locked_until && new Date(credential.locked_until).getTime() > Date.now());
    if (!credential || !matches || locked || credential.status !== 'active' || !credential.email_verified_at) {
      if (credential && !matches && !locked && credential.status === 'active') {
        await this.db.transaction(null, null, async (client) => {
          await client.query(`UPDATE auth_credentials SET failed_attempts=failed_attempts+1,locked_until=CASE WHEN failed_attempts+1>=10 THEN now()+interval '15 minutes' ELSE locked_until END,updated_at=now() WHERE user_id=$1`, [credential.user_id]);
        });
      }
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Email or password is incorrect.' });
    }
    await this.db.transaction(null, null, async (client) => {
      await client.query('UPDATE auth_credentials SET failed_attempts=0,locked_until=NULL,updated_at=now() WHERE user_id=$1', [credential.user_id]);
    });
    return this.issueSession(credential.user_id);
  }

  async requestPasswordReset(emailInput: string): Promise<void> {
    const email = emailInput.trim().toLowerCase();
    const account = await this.db.transaction(null, null, async (client) => {
      const credential = await client.query<{ user_id: string }>(
        'SELECT user_id FROM auth_credentials WHERE lower(email_normalized)=lower($1) LIMIT 1', [email],
      );
      const userId = credential.rows[0]?.user_id;
      if (!userId) return null;
      await client.query("SELECT set_config('app.user_id',$1,true)", [userId]);
      const user = await client.query<{ email: string }>(
        "SELECT email FROM app_users WHERE id=$1 AND status='active' AND email_verified_at IS NOT NULL LIMIT 1", [userId],
      );
      return user.rows[0] ? { user_id: userId, email: user.rows[0].email } : null;
    });
    if (account) await this.sendActionTokenWithoutAccountDisclosure(account.user_id, account.email, 'reset_password');
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) throw new BadRequestException({ code: 'PASSWORD_POLICY', message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.` });
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This reset link is invalid or expired.' });
    const passwordHash = await this.hashPassword(newPassword);
    await this.db.transaction(null, null, async (client) => {
      const result = await client.query<{ user_id: string }>(
        `SELECT user_id FROM auth_action_tokens WHERE token_hash=$1 AND purpose='reset_password' AND consumed_at IS NULL AND expires_at>now() LIMIT 1`, [this.tokenHash(token)],
      );
      const userId = result.rows[0]?.user_id;
      if (!userId) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This reset link is invalid or expired.' });
      await client.query("SELECT set_config('app.user_id',$1,true)", [userId]);
      const consumed = await client.query(`UPDATE auth_action_tokens SET consumed_at=now() WHERE token_hash=$1 AND purpose='reset_password' AND consumed_at IS NULL AND expires_at>now() RETURNING id`, [this.tokenHash(token)]);
      if (!consumed.rowCount) throw new BadRequestException({ code: 'INVALID_ACTION_TOKEN', message: 'This reset link is invalid or expired.' });
      await client.query('UPDATE auth_credentials SET password_hash=$2,password_changed_at=now(),failed_attempts=0,locked_until=NULL,updated_at=now() WHERE user_id=$1', [userId, passwordHash]);
      await client.query('UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
    });
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) throw new BadRequestException({ code: 'PASSWORD_POLICY', message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.` });
    const credential = await this.db.transaction(userId, null, async (client) => {
      const result = await client.query<{ password_hash: string }>('SELECT password_hash FROM auth_credentials WHERE user_id=$1', [userId]);
      return result.rows[0] ?? null;
    });
    if (!credential || !(await this.verifyPassword(currentPassword, credential.password_hash))) throw new UnauthorizedException({ code: 'CURRENT_PASSWORD_INVALID', message: 'Your current password is incorrect.' });
    const passwordHash = await this.hashPassword(newPassword);
    await this.db.transaction(userId, null, async (client) => {
      await client.query('UPDATE auth_credentials SET password_hash=$2,password_changed_at=now(),failed_attempts=0,locked_until=NULL,updated_at=now() WHERE user_id=$1', [userId, passwordHash]);
      await client.query('UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
    });
  }

  async listSessions(userId: string, currentToken: string) {
    return this.db.transaction(userId, null, async (client) => {
      const result = await client.query(
        `SELECT id,created_at AS "createdAt",expires_at AS "expiresAt",last_seen_at AS "lastSeenAt",
                (token_hash=$2) AS "current" FROM auth_sessions
         WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY last_seen_at DESC LIMIT 20`,
        [userId, this.tokenHash(currentToken)],
      );
      return { items: result.rows };
    });
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    await this.db.transaction(userId, null, async (client) => {
      const result = await client.query('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id', [sessionId, userId]);
      if (!result.rowCount) throw new NotFoundException({ code: 'SESSION_NOT_FOUND', message: 'The session was not found or is already revoked.' });
    });
  }

  async logout(token: string): Promise<void> {
    await this.db.transaction(null, null, async (client) => {
      await client.query('UPDATE auth_sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL', [this.tokenHash(token)]);
    });
  }
}
