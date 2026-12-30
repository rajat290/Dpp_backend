import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from './auth/current-user.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { parseBody, notFound } from './common/http';

const adminRoles = ['client_admin','operations_admin'] as const;
const scenarioSchema = z.object({ scenario: z.enum(['success','partial','invalid','failure']).default('success') }).strict();

@Controller()
export class IntegrationSyncController {
 constructor(private readonly db:DatabaseService){}

 @Post('workspaces/:workspaceId/integrations/:connectionId/test-sync')
 async testSync(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string,@Body() body:unknown){
  const input=parseBody(scenarioSchema,body);
  return this.db.withWorkspace(user,workspaceId,[...adminRoles],async(client)=>{
   const found=await client.query<{id:string;provider:string;display_name:string;status:string}>(
    'SELECT id,provider,display_name,status FROM integration_connections WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL FOR UPDATE',[connectionId,workspaceId]);
   if(!found.rows[0])return notFound();
   const active=await client.query(`SELECT id FROM integration_sync_runs WHERE connection_id=$1 AND workspace_id=$2 AND status IN ('queued','running') LIMIT 1`,[connectionId,workspaceId]);
   if(active.rows[0])return {run:{id:active.rows[0].id,status:'queued'},message:'A sync is already queued or running for this connection.'};
   const run=await client.query(`INSERT INTO integration_sync_runs(workspace_id,connection_id,sync_type,status,requested_by,scenario,progress_message)
    VALUES ($1,$2,'manual','queued',$3,$4,'Waiting for background worker')
    RETURNING id,status,scenario,created_at AS "createdAt"`,[workspaceId,connectionId,user.id,input.scenario]);
   const runId=run.rows[0].id as string;
   await client.query(`INSERT INTO integration_sync_jobs(workspace_id,run_id,connection_id,job_type,status,max_attempts)
    VALUES ($1,$2,$3,'test_sync','queued',3)`,[workspaceId,runId,connectionId]);
   await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
    VALUES ($1,$2,'integration.sync.queued','integration_sync_run',$3,$4::jsonb)`,
    [workspaceId,user.id,runId,JSON.stringify({connectionId,provider:found.rows[0].provider,scenario:input.scenario})]);
   return {run:{...run.rows[0],progressPercent:0,processedRecords:0},message:'Sync job queued. The background worker will process it independently of this request.'};
  });
 }

 @Post('workspaces/:workspaceId/integrations/:connectionId/sync-runs/:runId/retry')
 async retry(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string,@Param('runId') runId:string){
  return this.db.withWorkspace(user,workspaceId,[...adminRoles],async(client)=>{
   const failed=await client.query(`SELECT j.job_type,j.max_attempts,r.sync_type,r.scenario,c.provider
    FROM integration_sync_jobs j
    JOIN integration_sync_runs r ON r.id=j.run_id AND r.workspace_id=j.workspace_id
    JOIN integration_connections c ON c.id=j.connection_id AND c.workspace_id=j.workspace_id
    WHERE j.run_id=$1 AND j.connection_id=$2 AND j.workspace_id=$3 AND j.status='failed'
    FOR UPDATE OF j`,[runId,connectionId,workspaceId]);
   const previous=failed.rows[0];if(!previous)return notFound();
   const next=await client.query(`INSERT INTO integration_sync_runs(workspace_id,connection_id,sync_type,status,requested_by,scenario,progress_message)
    VALUES ($1,$2,$3,'queued',$4,$5,'Manually requeued from a failed run')
    RETURNING id,status,created_at AS "createdAt"`,[workspaceId,connectionId,previous.sync_type,user.id,previous.scenario]);
   const nextRunId=next.rows[0].id as string;
   await client.query(`INSERT INTO integration_sync_jobs(workspace_id,run_id,connection_id,job_type,status,max_attempts)
    VALUES ($1,$2,$3,$4,'queued',$5)`,[workspaceId,nextRunId,connectionId,previous.job_type,previous.max_attempts]);
   await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
    VALUES ($1,$2,'integration.sync.retried','integration_sync_run',$3,$4::jsonb)`,
    [workspaceId,user.id,nextRunId,JSON.stringify({connectionId,retriedRunId:runId,provider:previous.provider})]);
   return {run:{...next.rows[0],retriedRunId:runId},message:'A new sync job was queued. The failed run and its attempt history remain unchanged.'};
  });
 }

 @Get('workspaces/:workspaceId/integrations/:connectionId/records')
 async records(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string){
  return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
   const exists=await client.query('SELECT 1 FROM integration_connections WHERE id=$1 AND workspace_id=$2',[connectionId,workspaceId]);if(!exists.rows[0])return notFound();
   const result=await client.query(`SELECT id,provider,record_type AS "recordType",source_id AS "sourceId",display_name AS "displayName",
     attributes,created_at AS "createdAt",updated_at AS "updatedAt"
    FROM integration_records WHERE workspace_id=$1 AND connection_id=$2 ORDER BY updated_at DESC LIMIT 200`,[workspaceId,connectionId]);
   return {items:result.rows};
  });
 }

 @Get('workspaces/:workspaceId/integrations/:connectionId/sync-runs/:runId/events')
 async runEvents(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string,@Param('runId') runId:string){
  return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
   const run=await client.query('SELECT id FROM integration_sync_runs WHERE id=$1 AND connection_id=$2 AND workspace_id=$3',[runId,connectionId,workspaceId]);if(!run.rows[0])return notFound();
   const [events,attempts]=await Promise.all([
    client.query(`SELECT source_record_type AS "recordType",source_id AS "sourceId",outcome,display_name AS "displayName",message,created_at AS "createdAt"
     FROM integration_sync_record_events WHERE workspace_id=$1 AND run_id=$2 ORDER BY created_at`,[workspaceId,runId]),
    client.query(`SELECT attempt_number AS "attemptNumber",status,error_code AS "errorCode",error_message AS "errorMessage",started_at AS "startedAt",finished_at AS "finishedAt"
     FROM integration_sync_attempts WHERE workspace_id=$1 AND run_id=$2 ORDER BY attempt_number`,[workspaceId,runId])
   ]);
   return {events:events.rows,attempts:attempts.rows};
  });
 }
}