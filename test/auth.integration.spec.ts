import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../src/auth/auth.service';
import { DatabaseService } from '../src/database/database.service';
import type { EmailDeliveryService } from '../src/auth/email-delivery.service';

type Message = { to: string; subject: string; text: string };

test('PostgreSQL native-auth lifecycle enforces verification, recovery and session revocation', {
  skip: process.env.AUTH_INTEGRATION_TESTS !== 'true',
}, async () => {
  const db = new DatabaseService();
  if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('TEST_ADMIN_DATABASE_URL is required for privileged integration-test setup.');
  const adminPool = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, max: 1 });
  const messages: Message[] = [];
  const email = { send: async (message: Message) => { messages.push(message); } } as EmailDeliveryService;
  const auth = new AuthService(db, email);
  const address = `auth-${randomUUID()}@example.test`;
  const initialPassword = 'initial-test-password-123';
  const replacementPassword = 'replacement-test-password-456';

  try {
    const registration = await auth.register({ email: address, password: initialPassword, displayName: 'Integration Test' });
    assert.equal(registration.verificationRequired, true);
    assert.equal(registration.email, address);
    await assert.rejects(() => auth.login({ email: address, password: initialPassword }), UnauthorizedException);

    const verificationMessage = messages.at(-1);
    assert.ok(verificationMessage);
    const verificationToken = verificationMessage.text.match(/token=([A-Za-z0-9_-]{40,64})/)?.[1];
    assert.ok(verificationToken, 'verification email must contain a one-time token');
    const verificationAttempts = await Promise.allSettled([
      auth.verifyEmail(verificationToken),
      auth.verifyEmail(verificationToken),
    ]);
    assert.equal(verificationAttempts.filter((result) => result.status === 'fulfilled').length, 1, 'a one-time verification token must be consumed only once');
    const verifiedResult = verificationAttempts.find((result) => result.status === 'fulfilled');
    assert.ok(verifiedResult && verifiedResult.status === 'fulfilled');
    const verifiedSession = verifiedResult.value;
    assert.equal(verifiedSession.user.email, address);
    await assert.rejects(() => auth.verifyEmail(verificationToken));

    // An expired session must stop authenticating even if its cookie is still present.
    const verifiedTokenHash = createHash('sha256').update(verifiedSession.accessToken).digest();
    await db.transaction(verifiedSession.user.id, null, async (client) => {
      await client.query('UPDATE auth_sessions SET created_at=now()-interval \'2 days\',expires_at=now()-interval \'1 second\' WHERE token_hash=$1', [verifiedTokenHash]);
    });
    await assert.rejects(() => db.findPrincipalBySessionHash(verifiedTokenHash), UnauthorizedException);

    const loginSession = await auth.login({ email: address, password: initialPassword });
    const activeSessions = await auth.listSessions(loginSession.user.id, loginSession.accessToken);
    assert.equal(activeSessions.items.length, 1);
    assert.equal(activeSessions.items.filter((item: { current: boolean }) => item.current).length, 1);

    // A suspended account must not continue using an otherwise valid session.
    await adminPool.query("UPDATE app_users SET status='suspended' WHERE id=$1", [loginSession.user.id]);
    await assert.rejects(() => db.findPrincipalBySessionHash(createHash('sha256').update(loginSession.accessToken).digest()), UnauthorizedException);
    await adminPool.query("UPDATE app_users SET status='active' WHERE id=$1", [loginSession.user.id]);

    // Ten failed attempts trigger the credential lock; even the correct password
    // remains blocked until the account recovery flow resets the lock.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await assert.rejects(() => auth.login({ email: address, password: 'incorrect-test-password' }), UnauthorizedException);
    }
    await assert.rejects(() => auth.login({ email: address, password: initialPassword }), UnauthorizedException);
    const lockState = await db.transaction(null, null, async (client) => {
      const result = await client.query<{ failed_attempts: number; locked_until: Date | null }>(
        'SELECT failed_attempts,locked_until FROM auth_credentials WHERE lower(email_normalized)=lower($1)',
        [address],
      );
      return result.rows[0];
    });
    assert.equal(lockState.failed_attempts, 10);
    assert.ok(lockState.locked_until && new Date(lockState.locked_until).getTime() > Date.now());

    await auth.requestPasswordReset(address);
    const resetMessage = messages.at(-1);
    assert.ok(resetMessage);
    const resetToken = resetMessage.text.match(/token=([A-Za-z0-9_-]{40,64})/)?.[1];
    assert.ok(resetToken, 'reset email must contain a one-time token');
    await auth.resetPassword(resetToken, replacementPassword);
    assert.equal((await auth.listSessions(loginSession.user.id, loginSession.accessToken)).items.length, 0);
    await assert.rejects(() => auth.resetPassword(resetToken, 'another-valid-password-789'));
    await assert.rejects(() => auth.login({ email: address, password: initialPassword }), UnauthorizedException);

    const replacementSession = await auth.login({ email: address, password: replacementPassword });
    const remaining = await auth.listSessions(replacementSession.user.id, replacementSession.accessToken);
    assert.equal(remaining.items.length, 1);

    await auth.changePassword(replacementSession.user.id, replacementPassword, 'changed-password-7890');
    await assert.rejects(() => db.findPrincipalBySessionHash(
      createHash('sha256').update(replacementSession.accessToken).digest(),
    ), UnauthorizedException);
    await assert.rejects(() => auth.login({ email: address, password: replacementPassword }), UnauthorizedException);
    const changedPasswordSession = await auth.login({ email: address, password: 'changed-password-7890' });
    const changedSessions = await auth.listSessions(changedPasswordSession.user.id, changedPasswordSession.accessToken);
    assert.equal(changedSessions.items.length, 1);
    await auth.revokeSession(changedPasswordSession.user.id, changedSessions.items[0].id);
    assert.equal((await auth.listSessions(changedPasswordSession.user.id, changedPasswordSession.accessToken)).items.length, 0);
  } finally {
    await adminPool.end();
    await db.onModuleDestroy();
  }
});
