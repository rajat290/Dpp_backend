import { createHash, timingSafeEqual } from 'node:crypto';
import { Body, Controller, Get, Param, Patch, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { CurrentUser } from './auth/current-user.decorator';
import { Public } from './auth/public.decorator';
import { DatabaseService, AppPrincipal } from './database/database.service';
import { devSessionSchema, workspaceCreateSchema, workspacePatchSchema } from './common/schemas';
import { notFound, parseBody } from './common/http';
import { loadJose } from './auth/jose-loader';

@Controller()
export class CoreController {
  constructor(private readonly db: DatabaseService) {}

  @Get('healthz')
  @Public()
  async health() {
    await this.db.transaction(null, null, async (client) => { await client.query('SELECT 1'); });
    return { status: 'ok', database: 'connected', api: 'dpp-platform', timestamp: new Date().toISOString() };
  }

  @Post('dev/session')
  @Public()
  async devSession(@Body() body: unknown) {
    const input = parseBody(devSessionSchema, body);
    const secret = process.env.DEV_AUTH_SECRET;
    if (process.env.NODE_ENV === 'production' || process.env.DEV_AUTH_ENABLED !== 'true' || !secret) {
      throw new ServiceUnavailableException({ code: 'DEV_AUTH_DISABLED', message: 'Local development authentication is disabled.' });
    }
    const expected = createHash('sha256').update(secret).digest();
    const supplied = createHash('sha256').update(input.secret).digest();
    if (!timingSafeEqual(expected, supplied)) {
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Development credentials are invalid.' });
    }
    const email = input.email.toLowerCase();
    const { SignJWT } = await loadJose();
    const token = await new SignJWT({ email, email_verified: true, name: input.name })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dpp-local').setAudience('dpp-api')
      .setSubject(email).setIssuedAt().setExpirationTime('15m').sign(new TextEncoder().encode(secret));
    return { accessToken: token, tokenType: 'Bearer', expiresIn: 900, developmentOnly: true };
  }

  @Get('me')
  async me(@CurrentUser() user: AppPrincipal) {
    return { id: user.id, email: user.email, displayName: user.displayName, platformRole: user.platformRole };
  }

  @Get('workspaces')
  async workspaces(@CurrentUser() user: AppPrincipal) {
    return { items: await this.db.listWorkspaces(user), nextCursor: null };
  }

  @Post('workspaces')
  async createWorkspace(@CurrentUser() user: AppPrincipal, @Body() body: unknown) {
    const input = parseBody(workspaceCreateSchema, body);
    const row = await this.db.withUser(user, async (client) => {
      const result = await client.query<{ id: string }>(
        `SELECT provision_workspace($1, $2, $3, $4, $5, $6) AS id`,
        [user.id, input.legalName, input.displayName, input.countryCode ?? null, input.industry ?? null, input.businessEmail ?? null],
      );
      return result.rows[0];
    });
    return { workspaceId: row.id, status: 'onboarding' };
  }

  @Get('workspaces/:workspaceId')
  async workspace(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const result=await client.query(`SELECT w.id,w.status,w.settings,w.created_at AS "createdAt",o.legal_name AS "legalName",o.display_name AS "displayName",o.country_code AS "countryCode",o.industry,o.business_email AS "businessEmail",o.phone,o.website,o.address FROM workspaces w JOIN organizations o ON o.id=w.organization_id WHERE w.id=$1 AND w.archived_at IS NULL`,[workspaceId]);
      return result.rows[0]??notFound();
    });
  }

  @Patch('workspaces/:workspaceId')
  async updateWorkspace(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Body() body:unknown){
    const input=parseBody(workspacePatchSchema,body);
    return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
      const columns:Record<string,string>={legalName:'legal_name',displayName:'display_name',countryCode:'country_code',industry:'industry',businessEmail:'business_email',phone:'phone',website:'website',address:'address'};
      const entries=Object.entries(input).filter(([key,value])=>value!==undefined&&key in columns);
      if(!entries.length)return {updated:false};
      const organization=await client.query<{organization_id:string}>('SELECT organization_id FROM workspaces WHERE id=$1',[workspaceId]);
      if(!organization.rows[0])return notFound();
      const args:unknown[]=[organization.rows[0].organization_id];
      const sets=entries.map(([key,value])=>{args.push(key==='address'?JSON.stringify(value):value);return `${columns[key]}=$${args.length}${key==='address'?'::jsonb':''}`;});
      await client.query(`UPDATE organizations SET ${sets.join(',')},updated_at=now() WHERE id=$1`,args);
      await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id) VALUES ($1,$2,'workspace.profile.updated','workspace',$1)`,[workspaceId,user.id]);
      return {updated:true};
    });
  }

  @Get('workspaces/:workspaceId/modules')
  async workspaceModules(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(
        `SELECT m.module_key AS "key",m.label,m.description,m.navigation_group AS "group",m.sort_order AS "sortOrder",
                (m.always_enabled OR pm.module_key IS NOT NULL) AS enabled,
                COALESCE(ws.plan_key,'foundation') AS "planKey",
                COALESCE(sp.name,'Foundation') AS "planName"
         FROM module_catalog m
         LEFT JOIN workspace_subscriptions ws ON ws.workspace_id=$1 AND ws.status IN ('trialing','active') AND ws.starts_at <= now() AND (ws.ends_at IS NULL OR ws.ends_at > now())
         LEFT JOIN subscription_plans sp ON sp.plan_key=COALESCE(ws.plan_key,'foundation')
         LEFT JOIN subscription_plan_modules pm ON pm.plan_key=COALESCE(ws.plan_key,'foundation') AND pm.module_key=m.module_key
         ORDER BY m.sort_order`,
        [workspaceId],
      );
      const first = result.rows[0] as { planKey?: string; planName?: string } | undefined;
      return {
        plan: { key: first?.planKey ?? 'foundation', name: first?.planName ?? 'Foundation' },
        modules: result.rows.map((row) => ({
          key: row.key,
          label: row.label,
          description: row.description,
          group: row.group,
          sortOrder: row.sortOrder,
          enabled: row.enabled,
        })),
      };
    });
  }

  @Get('workspaces/:workspaceId/members')
  async members(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const result=await client.query(`SELECT m.user_id AS "userId",u.email,u.display_name AS "displayName",m.role,m.status,m.joined_at AS "joinedAt" FROM workspace_memberships m JOIN app_users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY m.created_at`,[workspaceId]);
      return {items:result.rows};
    });
  }

  @Get('workspaces/:workspaceId/activity')
  async activity(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const result=await client.query(`SELECT id,actor_user_id AS "actorUserId",action,target_type AS "targetType",target_id AS "targetId",occurred_at AS "occurredAt" FROM audit_events WHERE workspace_id=$1 ORDER BY occurred_at DESC LIMIT 100`,[workspaceId]);
      return {items:result.rows,nextCursor:null};
    });
  }
}
