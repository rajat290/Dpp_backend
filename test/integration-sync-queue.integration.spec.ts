import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CoreController } from '../src/core.controller';
import { DatabaseService, AppPrincipal } from '../src/database/database.service';

test('persistent sync queue claims jobs once and recovers expired worker leases',{
 skip:process.env.AUTH_INTEGRATION_TESTS!=='true',
},async()=>{
 if(!process.env.TEST_ADMIN_DATABASE_URL)throw new Error('TEST_ADMIN_DATABASE_URL is required.');
 const admin=new Pool({connectionString:process.env.TEST_ADMIN_DATABASE_URL,max:1});
 const db=new DatabaseService();
 const suffix=randomUUID();
 const ownerId=randomUUID();
 const ownerEmail=`sync-queue-${suffix}@example.test`;
 const owner:AppPrincipal={id:ownerId,issuer:'integration-test',subject:ownerId,email:ownerEmail,displayName:'Sync queue owner',platformRole:'user'};
 try{
  await admin.query(`INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name)
   VALUES ($1,'integration-test',$2,$3,now(),'Sync queue owner')`,[ownerId,ownerId,ownerEmail]);
  const core=new CoreController(db);
  const created=await core.createWorkspace(owner,{
   legalName:`Queue Test Company ${suffix.slice(0,8)}`,
   displayName:`Queue Test Workspace ${suffix.slice(0,8)}`,
   countryCode:'IN',industry:'Apparel',businessEmail:ownerEmail,
  });
  const workspaceId=created.workspaceId;
  const ids=await db.withWorkspace(owner,workspaceId,['client_admin'],async(client)=>{
   const connection=await client.query(`INSERT INTO integration_connections(workspace_id,provider,category,display_name,environment,selected_domains,status,created_by)
    VALUES ($1,'sap','ERP','Queue test connection','development','["materials"]'::jsonb,'draft',$2) RETURNING id`,[workspaceId,ownerId]);
   const run=await client.query(`INSERT INTO integration_sync_runs(workspace_id,connection_id,sync_type,status,requested_by,scenario)
    VALUES ($1,$2,'manual','queued',$3,'success') RETURNING id`,[workspaceId,connection.rows[0].id,ownerId]);
   const job=await client.query(`INSERT INTO integration_sync_jobs(workspace_id,run_id,connection_id,job_type,status,max_attempts)
    VALUES ($1,$2,$3,'test_sync','queued',3) RETURNING id`,[workspaceId,run.rows[0].id,connection.rows[0].id]);
   return {connectionId:connection.rows[0].id as string,runId:run.rows[0].id as string,jobId:job.rows[0].id as string};
  });
  const claim=()=>db.transaction(null,null,async(client)=>{
   await client.query("SELECT set_config('app.integration_worker','true',true)");
   const result=await client.query('SELECT * FROM claim_integration_sync_job($1,120)',[`worker-${suffix}`]);
   return result.rows[0]??null;
  });
  const first=await claim();
  assert.equal(first?.id,ids.jobId);
  assert.equal(first?.attempt_count,1);
  assert.equal(await claim(),null,'a live lease must prevent a second worker from claiming the same job');
  await db.withWorkspace(owner,workspaceId,['client_admin'],async(client)=>{
   await client.query(`UPDATE integration_sync_jobs SET locked_at=now()-interval '3 minutes'
    WHERE id=$1 AND workspace_id=$2`,[ids.jobId,workspaceId]);
  });
  const recovered=await claim();
  assert.equal(recovered?.id,ids.jobId);
  assert.equal(recovered?.attempt_count,2,'an expired worker lease must be reclaimed as a new attempt');
  const scoped=await db.withWorkspace(owner,workspaceId,'read',async(client)=>{
   const result=await client.query('SELECT status,attempt_count FROM integration_sync_jobs WHERE id=$1 AND workspace_id=$2',[ids.jobId,workspaceId]);
   return result.rows[0];
  });
  assert.equal(scoped.status,'running');
  assert.equal(scoped.attempt_count,2);
 }finally{
  await db.onModuleDestroy();
  await admin.end();
 }
});
