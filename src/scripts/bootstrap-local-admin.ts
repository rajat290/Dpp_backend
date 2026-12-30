import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { uuidV5 } from '../auth/identity';

function deriveScrypt(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

config({ path: resolve(__dirname, '../../../.env.local') });

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('This command is local-development only.');
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('MIGRATION_DATABASE_URL is required.');
  const url = new URL(connectionString);
  if (!['localhost','127.0.0.1','::1'].includes(url.hostname) || url.pathname !== '/dpp_local') {
    throw new Error('Refusing to bootstrap an administrator outside the local dpp_local database.');
  }
  const password = process.env.DEV_ADMIN_PASSWORD;
  if (!password || password.length < 12 || password.length > 128) {
    throw new Error('Set DEV_ADMIN_PASSWORD to a unique password between 12 and 128 characters in the ignored local .env.local file.');
  }
  const email = (process.env.DEV_ADMIN_EMAIL || 'admin@local.test').trim().toLowerCase();
  const displayName = process.env.DEV_ADMIN_NAME || 'Local Administrator';
  const userId = uuidV5(`dpp-native\n${email}`);
  const salt = randomBytes(16);
  const derived = await deriveScrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }) as Buffer;
  const passwordHash = `scrypt$32768$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  try {
    await pool.query(
      `INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name,platform_role,status)
       VALUES ($1,'dpp-native',$2,$3,now(),$4,'super_admin','active')
       ON CONFLICT (issuer,subject) DO UPDATE SET email=EXCLUDED.email,email_verified_at=now(),display_name=EXCLUDED.display_name,platform_role='super_admin',status='active',updated_at=now()`,
      [userId,email,email,displayName],
    );
    await pool.query(
      `INSERT INTO auth_credentials(user_id,email_normalized,password_hash)
       VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET email_normalized=EXCLUDED.email_normalized,password_hash=EXCLUDED.password_hash,failed_attempts=0,locked_until=NULL,password_changed_at=now(),updated_at=now()`,
      [userId,email,passwordHash],
    );
    process.stdout.write(`Local administrator ready: ${email}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : 'Local bootstrap failed'}\n`); process.exit(1); });
