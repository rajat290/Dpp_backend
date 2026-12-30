import { ForbiddenException, Injectable, OnModuleDestroy, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Pool, PoolClient, QueryResult } from 'pg';
import { forbidden, notFound, safeDatabaseError } from '../common/http';

export type AppPrincipal = {
  id: string;
  issuer: string;
  subject: string;
  email: string;
  displayName: string | null;
  platformRole: 'user' | 'super_admin' | 'operations_admin';
};
export type WorkspaceRole = 'client_admin' | 'client_contributor' | 'operations_admin';

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor() {
    if (!process.env.DATABASE_URL) throw new ServiceUnavailableException('DATABASE_URL is not configured.');
    // Use the configured provider CA explicitly; connection-string sslmode parameters can override pg's SSL options.
    const databaseUrl = new URL(process.env.DATABASE_URL);
    for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey']) databaseUrl.searchParams.delete(key);
    const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, '\n');
    const testWithoutTls = process.env.NODE_ENV === 'test' && process.env.DATABASE_SSL === 'false';
    if (!ca && !testWithoutTls) throw new ServiceUnavailableException('DATABASE_CA_CERT is not configured.');
    this.pool = new Pool({
      connectionString: databaseUrl.toString(),
      ssl: testWithoutTls ? false : { ca: ca!, rejectUnauthorized: true },
      max: Number(process.env.DATABASE_POOL_MAX || 12),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
    });
  }

  async onModuleDestroy() { await this.pool.end(); }

  async transaction<T>(userId: string | null, workspaceId: string | null, action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [userId ?? '', workspaceId ?? '']);
      const value = await action(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      return safeDatabaseError(error);
    } finally {
      client.release();
    }
  }

  async findPrincipalBySessionHash(tokenHash: Buffer): Promise<AppPrincipal> {
    return this.transaction(null, null, async (client) => {
      const session = await client.query<{ user_id: string }>(
        `SELECT user_id FROM auth_sessions
         WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > now()
         LIMIT 1`,
        [tokenHash],
      );
      const userId = session.rows[0]?.user_id;
      if (!userId) throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'The session is invalid or expired.' });
      await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      const result = await client.query<AppPrincipal & { status: string }>(
        `SELECT id,issuer,subject,email,display_name AS "displayName",
                platform_role AS "platformRole",status
         FROM app_users WHERE id=$1`,
        [userId],
      );
      const row = result.rows[0];
      if (!row || row.status !== 'active') throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'This account is unavailable.' });
      await client.query('UPDATE auth_sessions SET last_seen_at=now() WHERE user_id=$1 AND token_hash=$2', [userId, tokenHash]);
      const { status: _status, ...principal } = row;
      return principal;
    });
  }

  async ensurePrincipal(principal: Omit<AppPrincipal, 'platformRole'>): Promise<AppPrincipal> {
    return this.transaction(principal.id, null, async (client) => {
      const result = await client.query<AppPrincipal & { status: string }>(
        `INSERT INTO app_users(id, issuer, subject, email, email_verified_at, display_name)
         VALUES ($1, $2, $3, $4, now(), $5)
         ON CONFLICT (issuer, subject) DO UPDATE SET email=EXCLUDED.email,
           email_verified_at=now(), display_name=EXCLUDED.display_name, last_seen_at=now(), updated_at=now()
         RETURNING id, issuer, subject, email, display_name AS "displayName", platform_role AS "platformRole", status`,
        [principal.id, principal.issuer, principal.subject, principal.email, principal.displayName],
      );
      const row = result.rows[0];
      if (!row || row.status !== 'active') throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'This account is unavailable.' });
      return { ...row, platformRole: row.platformRole };
    });
  }

  async withWorkspace<T>(principal: AppPrincipal, workspaceId: string, allowed: WorkspaceRole[] | 'read', action: (client: PoolClient, role: WorkspaceRole) => Promise<T>): Promise<T> {
    return this.transaction(principal.id, workspaceId, async (client) => {
      const workspace = await client.query(`SELECT status,archived_at FROM workspaces WHERE id=$1`,[workspaceId]);
      if(!workspace.rows[0]||workspace.rows[0].archived_at||workspace.rows[0].status==='suspended'||workspace.rows[0].status==='archived')return notFound();
      const membership = await client.query<{ role: WorkspaceRole }>(
        `SELECT role::text AS role FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2 AND status='active'
         UNION ALL
         SELECT 'operations_admin'::text AS role FROM internal_workspace_assignments
         WHERE workspace_id=$1 AND user_id=$2 AND revoked_at IS NULL
         LIMIT 1`, [workspaceId, principal.id],
      );
      const role = membership.rows[0]?.role;
      if (!role) return notFound();
      if (allowed !== 'read' && !allowed.includes(role)) return forbidden();
      return action(client, role);
    });
  }

  async listWorkspaces(principal: AppPrincipal) {
    return this.transaction(principal.id, null, async (client) => {
      const access = await client.query<{ workspace_id: string; role: WorkspaceRole }>(
        `SELECT workspace_id, role::text AS role FROM workspace_memberships WHERE user_id=$1 AND status='active'
         UNION ALL
         SELECT workspace_id, 'operations_admin'::text AS role FROM internal_workspace_assignments WHERE user_id=$1 AND revoked_at IS NULL`,
        [principal.id],
      );
      const result = [];
      for (const item of access.rows) {
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [item.workspace_id]);
        const row = await client.query(
          `SELECT w.id, w.status, w.created_at AS "createdAt", o.legal_name AS "legalName", o.display_name AS "displayName", o.country_code AS "countryCode", o.industry
           FROM workspaces w JOIN organizations o ON o.id=w.organization_id WHERE w.id=$1 AND w.archived_at IS NULL`, [item.workspace_id],
        );
        if (row.rows[0]) result.push({ ...row.rows[0], role: item.role });
      }
      await client.query("SELECT set_config('app.workspace_id', '', true)");
      return result;
    });
  }

  async assertWorkspaceModule(principal: AppPrincipal, workspaceId: string, moduleKey: string): Promise<void> {
    await this.withWorkspace(principal, workspaceId, 'read', async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        `SELECT (m.always_enabled OR pm.module_key IS NOT NULL) AS enabled
         FROM module_catalog m
         LEFT JOIN workspace_subscriptions ws ON ws.workspace_id=$1
           AND ws.status IN ('trialing','active')
           AND (ws.ends_at IS NULL OR ws.ends_at > now())
         LEFT JOIN subscription_plan_modules pm
           ON pm.plan_key=COALESCE(ws.plan_key,'foundation') AND pm.module_key=m.module_key
         WHERE m.module_key=$2`,
        [workspaceId, moduleKey],
      );
      if (result.rows[0]?.enabled !== true) {
        throw new ForbiddenException({
          code: 'MODULE_NOT_ENTITLED',
          message: 'This workspace plan does not include the requested module.',
          module: moduleKey,
        });
      }
    });
  }

  async assertSupplierWorkspaceModule(principal: AppPrincipal, workspaceId: string, moduleKey: string): Promise<void> {
    await this.withSupplierWorkspace(principal, workspaceId, async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        `SELECT (m.always_enabled OR pm.module_key IS NOT NULL) AS enabled
         FROM module_catalog m
         LEFT JOIN workspace_subscriptions ws ON ws.workspace_id=$1
           AND ws.status IN ('trialing','active')
           AND (ws.ends_at IS NULL OR ws.ends_at > now())
         LEFT JOIN subscription_plan_modules pm
           ON pm.plan_key=COALESCE(ws.plan_key,'foundation') AND pm.module_key=m.module_key
         WHERE m.module_key=$2`,
        [workspaceId, moduleKey],
      );
      if (result.rows[0]?.enabled !== true) {
        throw new ForbiddenException({
          code: 'MODULE_NOT_ENTITLED',
          message: 'This workspace plan does not include the requested module.',
          module: moduleKey,
        });
      }
    });
  }

  async withUser<T>(principal: AppPrincipal, action: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.transaction(principal.id, null, action);
  }

  async withSupplierWorkspace<T>(principal: AppPrincipal, workspaceId: string, action: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.transaction(principal.id, workspaceId, async (client) => {
      const access = await client.query(
        `SELECT 1 FROM supplier_memberships WHERE user_id=$1 AND workspace_id=$2 AND status='active' LIMIT 1`,
        [principal.id, workspaceId],
      );
      if (!access.rowCount) return notFound();
      return action(client);
    });
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(client: PoolClient, sql: string, values: unknown[] = []): Promise<QueryResult<T>> {
    return client.query<T>(sql, values);
  }
}
