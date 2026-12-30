import { BadRequestException, Body, ConflictException, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from './auth/current-user.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { notFound, parseBody } from './common/http';

const adminRoles = ['client_admin','operations_admin'] as const;
const providerDomains: Record<string,string[]> = {
  sap: ['materials','suppliers','purchase_orders','production_batches'],
  oracle: ['materials','suppliers','purchase_orders','inventory','work_orders'],
  dynamics: ['products','suppliers','purchase_orders','inventory','production'],
  salesforce: ['buyer_accounts','contacts','opportunities'],
};
const createConnectionSchema = z.object({
  provider: z.enum(['sap','oracle','dynamics','salesforce']),
  displayName: z.string().trim().min(2).max(120),
  instanceUrl: z.string().trim().url().optional().or(z.literal('')),
  environment: z.enum(['production','sandbox','development']).default('production'),
  selectedDomains: z.array(z.string()).min(1).max(12),
  providerConfig: z.object({tenantId:z.string().trim().max(128).optional(),companyId:z.string().trim().max(128).optional(),apiVersion:z.string().trim().max(32).optional(),sapClient:z.string().trim().max(3).optional()}).strict().default({}),
}).strict();

@Controller()
export class IntegrationsController {
  constructor(private readonly db: DatabaseService) {}

  @Get('workspaces/:workspaceId/integrations')
  async list(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const connections=await client.query(
        `SELECT id,provider,category,display_name AS "displayName",instance_url AS "instanceUrl",
          provider_config AS "providerConfig",environment,selected_domains AS "selectedDomains",status,authorization_method AS "authorizationMethod",
          external_account_id AS "externalAccountId",last_health_check_at AS "lastHealthCheckAt",
          last_error_code AS "lastErrorCode",last_error_message AS "lastErrorMessage",
          created_at AS "createdAt",updated_at AS "updatedAt",
          EXISTS(SELECT 1 FROM integration_credentials cr WHERE cr.connection_id=integration_connections.id AND cr.workspace_id=integration_connections.workspace_id) AS "hasCredentials"
         FROM integration_connections WHERE workspace_id=$1 AND disabled_at IS NULL ORDER BY created_at DESC`,
        [workspaceId],
      );
      const recentRuns=await client.query(
        `SELECT r.id,r.connection_id AS "connectionId",r.sync_type AS "syncType",COALESCE(j.status,r.status) AS status,
          r.records_read AS "recordsRead",r.records_created AS "recordsCreated",
          r.records_updated AS "recordsUpdated",r.records_skipped AS "recordsSkipped",r.scenario,
          r.attempts AS attempts,r.duplicates,r.invalid_records AS "invalidRecords",r.needs_review AS "needsReview",
          r.error_code AS "errorCode",r.error_summary AS "errorSummary",r.progress_percent AS "progressPercent",
          r.processed_records AS "processedRecords",r.progress_message AS "progressMessage",
          j.status AS "jobStatus",j.retry_count AS "retryCount",j.available_at AS "nextRunAt",
          COALESCE(ev.failed_records,0) AS "failedRecords",
          r.started_at AS "startedAt",r.finished_at AS "finishedAt",r.created_at AS "createdAt"
         FROM integration_sync_runs r LEFT JOIN integration_sync_jobs j ON j.run_id=r.id AND j.workspace_id=r.workspace_id
         LEFT JOIN LATERAL (
          SELECT count(*) FILTER (WHERE outcome='failed')::integer AS failed_records
          FROM integration_sync_record_events e WHERE e.workspace_id=r.workspace_id AND e.run_id=r.id
         ) ev ON true
         WHERE r.workspace_id=$1
         ORDER BY r.created_at DESC LIMIT 30`,
        [workspaceId],
      );
      return {items:connections.rows,recentRuns:recentRuns.rows};
    });
  }

  @Post('workspaces/:workspaceId/integrations')
  async create(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Body() body: unknown) {
    const input=parseBody(createConnectionSchema,body);
    const allowed=providerDomains[input.provider];
    if(input.selectedDomains.some((domain)=>!allowed.includes(domain)) || new Set(input.selectedDomains).size!==input.selectedDomains.length) {
      throw new BadRequestException({code:'INVALID_DATA_DOMAINS',message:'Choose only data domains supported by the selected provider.'});
    }
    let instanceUrl: string | null=null;
    if(input.instanceUrl) {
      const parsed=new URL(input.instanceUrl);
      if(parsed.protocol!=='https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new BadRequestException({code:'INVALID_INSTANCE_URL',message:'Use a secure HTTPS instance URL without credentials, query parameters or fragments.'});
      }
      instanceUrl=parsed.origin;
    }
    const category=input.provider==='salesforce'?'CRM':'ERP';
    return this.db.withWorkspace(user,workspaceId,[...adminRoles],async(client)=>{
      const result=await client.query(
        `INSERT INTO integration_connections(workspace_id,provider,category,display_name,instance_url,provider_config,environment,selected_domains,status,authorization_method,created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,'draft','not_configured',$9)
         RETURNING id,provider,category,display_name AS "displayName",instance_url AS "instanceUrl",provider_config AS "providerConfig",
          environment,selected_domains AS "selectedDomains",status,authorization_method AS "authorizationMethod",created_at AS "createdAt"`,
        [workspaceId,input.provider,category,input.displayName,instanceUrl,JSON.stringify(input.providerConfig),input.environment,JSON.stringify(input.selectedDomains),user.id],
      );
      const connection=result.rows[0];
      await client.query(
        `INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
         VALUES ($1,$2,'integration.connection.requested','integration_connection',$3,$4::jsonb)`,
        [workspaceId,user.id,connection.id,JSON.stringify({provider:input.provider,environment:input.environment,selectedDomains:input.selectedDomains,providerConfig:input.providerConfig})],
      );
      return {connection,authorization:{status:'not_configured',message:'Provider authorization is not enabled yet. No credentials have been collected or stored.'}};
    });
  }

  @Patch('workspaces/:workspaceId/integrations/:connectionId/disable')
  async disable(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Param('connectionId') connectionId: string) {
    return this.db.withWorkspace(user,workspaceId,[...adminRoles],async(client)=>{
      const result=await client.query(
        `UPDATE integration_connections SET status='disabled',disabled_at=COALESCE(disabled_at,now()),updated_at=now()
         WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL
         RETURNING id,provider,status,disabled_at AS "disabledAt"`,
        [connectionId,workspaceId],
      );
      if(!result.rows[0])return notFound();
      await client.query('DELETE FROM integration_credentials WHERE connection_id=$1 AND workspace_id=$2',[connectionId,workspaceId]);
      await client.query('DELETE FROM integration_oauth_states WHERE connection_id=$1 AND workspace_id=$2',[connectionId,workspaceId]);
      await client.query(
        `INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id)
         VALUES ($1,$2,'integration.connection.disabled','integration_connection',$3)`,
        [workspaceId,user.id,connectionId],
      );
      return result.rows[0];
    });
  }

  @Post('workspaces/:workspaceId/integrations/:connectionId/sync')
  async requestSync(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Param('connectionId') connectionId: string) {
    return this.db.withWorkspace(user,workspaceId,[...adminRoles],async(client)=>{
      const connection=await client.query(
        `SELECT id,status,provider FROM integration_connections
         WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL FOR UPDATE`,
        [connectionId,workspaceId],
      );
      const row=connection.rows[0];
      if(!row)return notFound();
      if(row.status!=='connected') {
        throw new ConflictException({code:'INTEGRATION_NOT_CONNECTED',message:'A sync cannot be queued until provider authorization and connection health checks are complete.'});
      }
      const active=await client.query(
        `SELECT id FROM integration_sync_runs WHERE connection_id=$1 AND workspace_id=$2 AND status IN ('queued','running') LIMIT 1`,
        [connectionId,workspaceId],
      );
      if(active.rows[0])throw new ConflictException({code:'SYNC_ALREADY_ACTIVE',message:'A sync is already queued or running for this connection.'});
      const run=await client.query(
        `INSERT INTO integration_sync_runs(workspace_id,connection_id,sync_type,status,requested_by,progress_message)
         VALUES ($1,$2,'manual','queued',$3,'Waiting for background worker')
         RETURNING id,status,sync_type AS "syncType",created_at AS "createdAt"`,
        [workspaceId,connectionId,user.id],
      );
      await client.query(
        `INSERT INTO integration_sync_jobs(workspace_id,run_id,connection_id,job_type,status,max_attempts)
         VALUES ($1,$2,$3,'provider_sync','queued',3)`,
        [workspaceId,run.rows[0].id,connectionId],
      );
      await client.query(
        `INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
         VALUES ($1,$2,'integration.sync.requested','integration_sync_run',$3,$4::jsonb)`,
        [workspaceId,user.id,run.rows[0].id,JSON.stringify({connectionId,provider:row.provider})],
      );
      return {run:run.rows[0],message:'Sync request queued for the integration worker.'};
    });
  }

  @Get('workspaces/:workspaceId/integrations/:connectionId/sync-runs')
  async syncRuns(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Param('connectionId') connectionId: string) {
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const exists=await client.query('SELECT 1 FROM integration_connections WHERE id=$1 AND workspace_id=$2',[connectionId,workspaceId]);
      if(!exists.rows[0])return notFound();
      const result=await client.query(
        `SELECT r.id,r.sync_type AS "syncType",COALESCE(j.status,r.status) AS status,records_read AS "recordsRead",
          records_created AS "recordsCreated",records_updated AS "recordsUpdated",
          records_skipped AS "recordsSkipped",error_code AS "errorCode",
          error_summary AS "errorSummary",progress_percent AS "progressPercent",
          processed_records AS "processedRecords",progress_message AS "progressMessage",
          j.status AS "jobStatus",j.retry_count AS "retryCount",
          j.available_at AS "nextRunAt",started_at AS "startedAt",
          finished_at AS "finishedAt",r.created_at AS "createdAt"
         FROM integration_sync_runs r LEFT JOIN integration_sync_jobs j ON j.run_id=r.id AND j.workspace_id=r.workspace_id
         WHERE r.connection_id=$1 AND r.workspace_id=$2
         ORDER BY r.created_at DESC LIMIT 50`,
        [connectionId,workspaceId],
      );
      return {items:result.rows};
    });
  }
}
