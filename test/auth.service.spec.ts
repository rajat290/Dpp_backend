import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../src/auth/auth.service';
import type { DatabaseService } from '../src/database/database.service';
import type { EmailDeliveryService } from '../src/auth/email-delivery.service';

const service = new AuthService({} as DatabaseService, {} as EmailDeliveryService);

test('password hashes use salted scrypt and verify only the matching password', async () => {
  const password = 'a-long-unique-test-password';
  const encoded = await (service as unknown as { hashPassword(value: string): Promise<string> }).hashPassword(password);
  assert.match(encoded, /^scrypt\$32768\$8\$1\$/);
  assert.equal(await (service as unknown as { verifyPassword(value: string, hash: string): Promise<boolean> }).verifyPassword(password, encoded), true);
  assert.equal(await (service as unknown as { verifyPassword(value: string, hash: string): Promise<boolean> }).verifyPassword('incorrect-password', encoded), false);
});

test('password verification rejects malformed or unsupported hash encodings', async () => {
  const verify = (service as unknown as { verifyPassword(value: string, hash: string): Promise<boolean> }).verifyPassword.bind(service);
  assert.equal(await verify('any-password', 'plain-text-password'), false);
  assert.equal(await verify('any-password', 'scrypt$16384$8$1$bad$bad'), false);
  assert.equal(await verify('any-password', 'scrypt$32768$8$1$bad$bad'), false);
});
