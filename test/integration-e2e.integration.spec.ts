import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CoreController } from '../src/core.controller';
import { DatabaseService, AppPrincipal } from '../src/database/database.service';

test('integration records are idempotent, updateable and isolated by workspace', {
 skip: process.env.AUTH_INTEGRATION_TESTS !== 'true',
}, async () => {
 if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('TEST_ADMIN_DATABASE_URL is required.');
 const admin = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, max: 1 });
 const db = new DatabaseService();
 const core = new CoreController(db);
 const suffix = randomUUID();
 const makeOwner = async (label: string): Promise<AppPrincipal> => {
  const id = randomUUID();
  const email = `integration-e2e-${label}-${suffix}@example.test`;
  await admin.query(`INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name)
   VALUES ($1,'integration-test',$2,$3,now(),$4)`, [id,id,email,label]);
  return { id, issuer:'integration-test', subject:id, email, displayName:label, platformRole:'user' };
 };
 try {
  const ownerA = await makeOwner('tenant-a');
  const ownerB = await makeOwner('tenant-b');
  const workspaceA = (await core.createWorkspace(ownerA, {
   legalName:`Integration E2E A ${suffix.slice(0,8)}`, displayName:`Integration E2E A ${suffix.slice(0,8)}`,
   countryCode:'IN', industry:'Apparel', businessEmail:ownerA.email,
  })).workspaceId;
  const workspaceB = (await core.createWorkspace(ownerB, {
   legalName:`Integration E2E B ${suffix.slice(0,8)}`, displayName:`Integration E2E B ${suffix.slice(0,8)}`,
   countryCode:'IN', industry:'Apparel', businessEmail:ownerB.email,
  })).workspaceId;

  const createFixture = async (owner: AppPrincipal, workspaceId: string, displayName: string) =>
   db.withWorkspace(owner, workspaceId, ['client_admin'], async client => {
    const connection = await client.query(`INSERT INTO integration_connections
     (workspace_id,provider,category,display_name,environment,selected_domains,status,created_by)
     VALUES ($1,'sap','ERP',$2,'development','["materials"]'::jsonb,'connected',$3) RETURNING id`,
     [workspaceId, displayName, owner.id]);
    const connectionId = connection.rows[0].id as string;
    const run = await client.query(`INSERT INTO integration_sync_runs
     (workspace_id,connection_id,sync_type,status,requested_by,scenario)
     VALUES ($1,$2,'manual','running',$3,'live') RETURNING id`,
     [workspaceId,connectionId,owner.id]);
    return { connectionId, runId: run.rows[0].id as string };
   });
  const a = await createFixture(ownerA, workspaceA, 'Tenant A SAP');
  const b = await createFixture(ownerB, workspaceB, 'Tenant B SAP');

  const upsert = (owner: AppPrincipal, workspaceId: string, fixture: {connectionId:string;runId:string}, displayName: string, attributes: Record<string,string>) =>
   db.withWorkspace(owner, workspaceId, ['client_admin'], async client => {
    const key = [fixture.connectionId,'sap','material','MAT-E2E-1'].join(':');
    const result = await client.query(`INSERT INTO integration_records
     (workspace_id,connection_id,provider,record_type,source_record_type,source_id,display_name,attributes,idempotency_key,first_seen_run_id,last_seen_run_id)
     VALUES ($1,$2,'sap','material','material','MAT-E2E-1',$3,$4::jsonb,$5,$6,$6)
     ON CONFLICT (workspace_id,connection_id,record_type,source_id) DO UPDATE
     SET display_name=EXCLUDED.display_name,attributes=EXCLUDED.attributes,last_seen_run_id=EXCLUDED.last_seen_run_id,updated_at=now()
     WHERE integration_records.display_name IS DISTINCT FROM EXCLUDED.display_name
       OR integration_records.attributes IS DISTINCT FROM EXCLUDED.attributes
     RETURNING id,(xmax=0) AS inserted`,
     [workspaceId,fixture.connectionId,displayName,JSON.stringify(attributes),key,fixture.runId]);
    return result.rows[0] ?? null;
   });

  const created = await upsert(ownerA,workspaceA,a,'Organic cotton jersey',{composition:'100% cotton'});
  assert.equal(created?.inserted,true,'first import creates a canonical record');
  const duplicate = await upsert(ownerA,workspaceA,a,'Organic cotton jersey',{composition:'100% cotton'});
  assert.equal(duplicate,null,'an identical re-import is idempotently skipped');
  const updated = await upsert(ownerA,workspaceA,a,'Organic cotton jersey 180 GSM',{composition:'100% organic cotton'});
  assert.equal(updated?.inserted,false,'changed source data updates the existing canonical record');

  await upsert(ownerB,workspaceB,b,'Tenant B material',{composition:'100% linen'});
  const visibleA = await db.withWorkspace(ownerA,workspaceA,'read',async client =>
   client.query(`SELECT source_id,display_name,attributes FROM integration_records`));
  assert.equal(visibleA.rows.length,1,'row-level security exposes only tenant A records without an application-supplied workspace filter');
  assert.equal(visibleA.rows[0].display_name,'Organic cotton jersey 180 GSM');
  assert.deepEqual(visibleA.rows[0].attributes,{composition:'100% organic cotton'});
  await assert.rejects(() => db.withWorkspace(ownerA,workspaceB,'read',async client =>
   client.query('SELECT * FROM integration_records WHERE workspace_id=$1',[workspaceB])),
   'a workspace owner cannot enter another workspace scope');

  const rls = await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity
   FROM pg_class WHERE relname = ANY($1::text[])`,
   [['integration_records','integration_sync_record_events','integration_sync_attempts','integration_sync_jobs']]);
  assert.equal(rls.rowCount,4);
  for (const table of rls.rows as Array<{relname:string;relrowsecurity:boolean;relforcerowsecurity:boolean}>) {
   assert.equal(table.relrowsecurity,true,`RLS enabled for ${table.relname}`);
   assert.equal(table.relforcerowsecurity,true,`RLS forced for ${table.relname}`);
  }
 } finally {
  await db.onModuleDestroy();
  await admin.end();
 }
});
