import { randomBytes, randomUUID, scrypt as scryptCallback } from 'node:crypto';
import { Pool } from 'pg';

type Role = 'super_admin' | 'operations_admin' | 'user';

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$32768$8$1$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function main() {
  if (process.env.STAGING_TEST_ACCOUNTS_ENABLED !== 'true' || process.env.APP_ENV !== 'staging') {
    throw new Error('Refusing to run: set APP_ENV=staging and STAGING_TEST_ACCOUNTS_ENABLED=true explicitly.');
  }
  const sharedPassword = process.env.STAGING_TEST_ACCOUNTS_PASSWORD;
  if (!sharedPassword || sharedPassword.length < 12 || sharedPassword.length > 128) {
    throw new Error('STAGING_TEST_ACCOUNTS_PASSWORD is required and must be 12-128 characters.');
  }
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('MIGRATION_DATABASE_URL is required (use the staging migration-role connection, never the runtime role).');
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid PostgreSQL connection URL.');
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000 });
  const accounts = [
    { key: 'platform_admin', email: 'platform.admin@fibratrace.test', name: 'FibraTrace Staging Platform Admin', role: 'super_admin' as Role },
    { key: 'operations_admin', email: 'operations.admin@fibratrace.test', name: 'FibraTrace Staging Operations', role: 'operations_admin' as Role },
    { key: 'manufacturer_admin', email: 'manufacturer.admin@fibratrace.test', name: 'Staging Manufacturer Admin', role: 'user' as Role },
    { key: 'manufacturer_contributor', email: 'manufacturer.member@fibratrace.test', name: 'Staging Manufacturer Contributor', role: 'user' as Role },
    { key: 'supplier_user', email: 'supplier.user@fibratrace.test', name: 'Staging Supplier User', role: 'user' as Role },
  ];
  const credentials = accounts.map((account) => ({ ...account, password: sharedPassword }));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids: Record<string, string> = {};
    for (const account of credentials) {
      const id = randomUUID();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name,platform_role,status)
         VALUES ($1,'dpp-native',$2,$3,now(),$4,$5,'active')
         ON CONFLICT (issuer,subject) DO UPDATE SET email=EXCLUDED.email,email_verified_at=now(),
           display_name=EXCLUDED.display_name,platform_role=EXCLUDED.platform_role,status='active',updated_at=now()
         RETURNING id`,
        [id, account.email, account.email, account.name, account.role],
      );
      const userId = inserted.rows[0].id;
      ids[account.key] = userId;
      await client.query(
        `INSERT INTO auth_credentials(user_id,email_normalized,password_hash)
         VALUES ($1,$2,$3)
         ON CONFLICT (user_id) DO UPDATE SET email_normalized=EXCLUDED.email_normalized,
           password_hash=EXCLUDED.password_hash,failed_attempts=0,locked_until=NULL,password_changed_at=now(),updated_at=now()`,
        [userId, account.email, await passwordHash(account.password)],
      );
      await client.query('UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
    }

    const org = await client.query<{ id: string }>(
      `INSERT INTO organizations(legal_name,display_name,country_code,industry,business_email)
       VALUES ('FibraTrace Staging Manufacturer Pvt Ltd','FibraTrace Staging Manufacturer','IN','Textile manufacturing','manufacturer.admin@fibratrace.test')
       RETURNING id`,
    );
    const workspace = await client.query<{ id: string }>(
      `INSERT INTO workspaces(organization_id,status) VALUES ($1,'active')
       ON CONFLICT (organization_id) DO UPDATE SET status='active',archived_at=NULL
       RETURNING id`,
      [org.rows[0].id],
    );
    const workspaceId = workspace.rows[0].id;
    await client.query(
      `INSERT INTO workspace_memberships(workspace_id,user_id,role,status,joined_at)
       VALUES ($1,$2,'client_admin','active',now()),($1,$3,'client_contributor','active',now())
       ON CONFLICT (workspace_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active',joined_at=now(),updated_at=now()`,
      [workspaceId, ids.manufacturer_admin, ids.manufacturer_contributor],
    );
    await client.query(
      `INSERT INTO internal_workspace_assignments(workspace_id,user_id,assigned_by)
       VALUES ($1,$2,$3) ON CONFLICT (workspace_id,user_id) WHERE revoked_at IS NULL DO NOTHING`,
      [workspaceId, ids.operations_admin, ids.platform_admin],
    );
    const supplierIdentity = await client.query<{ id: string }>(
      `INSERT INTO supplier_identities(legal_name,normalized_name,country_code)
       VALUES ('FibraTrace Staging Yarn Supplier','fibratrace-staging-yarn-supplier','IN')
       ON CONFLICT (normalized_name) DO UPDATE SET legal_name=EXCLUDED.legal_name
       RETURNING id`,
    );
    const supplierRelationship = await client.query<{ id: string }>(
      `INSERT INTO supplier_relationships(workspace_id,supplier_identity_id,display_name,supplier_type,category,status)
       VALUES ($1,$2,'FibraTrace Staging Yarn Supplier','Material supplier','Yarn','approved')
       ON CONFLICT (workspace_id,supplier_identity_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='approved'
       RETURNING id`,
      [workspaceId, supplierIdentity.rows[0].id],
    );
    await client.query(
      `INSERT INTO supplier_memberships(workspace_id,supplier_relationship_id,user_id,status)
       VALUES ($1,$2,$3,'active')
       ON CONFLICT (workspace_id,supplier_relationship_id,user_id) DO UPDATE SET status='active',updated_at=now()`,
      [workspaceId, supplierRelationship.rows[0].id, ids.supplier_user],
    );
    await client.query('COMMIT');
    process.stdout.write(JSON.stringify({
      environment: 'staging',
      workspaceId,
      accounts: credentials.map(({ key, email, name, role, password }) => ({ key, email, name, platformRole: role, password })),
      note: 'All staging test accounts share STAGING_TEST_ACCOUNTS_PASSWORD. Re-running resets these test-account passwords and revokes their existing sessions.',
    }, null, 2) + '\n');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`Staging test-account bootstrap failed: ${error instanceof Error ? error.message : 'unknown error'}\\n`);
  process.exitCode = 1;
});
