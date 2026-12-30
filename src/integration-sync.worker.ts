import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from './database/database.service';
import { ProductionProviderAdapterService, type CanonicalProviderRecord } from './integration-provider-adapters.service';

type Provider = 'sap'|'oracle'|'dynamics'|'salesforce';
type RecordType = 'material'|'supplier'|'purchase_order'|'production_batch'|'buyer_account'|'contact'|'opportunity';
type Fixture = { sourceId:string; recordType:RecordType; displayName:string; attributes:Record<string,string|number|boolean|null>; review?:boolean };
type ClaimedJob = {id:string;workspace_id:string;run_id:string;connection_id:string;job_type:'test_sync'|'provider_sync';attempt_count:number;max_attempts:number;retry_count:number};
const fixtures:Record<Provider,Fixture[]> = {
 sap:[
  {sourceId:'MAT-SAP-1001',recordType:'material',displayName:'Organic cotton jersey 180 GSM',attributes:{sku:'MAT-SAP-1001',composition:'100% organic cotton',baseUnit:'KG',plant:'IN-TIR-01'}},
  {sourceId:'VEN-SAP-204',recordType:'supplier',displayName:'Kaveri Textile Mills',attributes:{supplierCode:'VEN-SAP-204',country:'India',city:'Coimbatore',qualification:'approved'}},
  {sourceId:'PO-SAP-78142',recordType:'purchase_order',displayName:'Purchase order 78142',attributes:{poNumber:'78142',supplierCode:'VEN-SAP-204',quantity:2400,unit:'KG',currency:'INR',deliveryDate:'2026-12-20'}},
  {sourceId:'BATCH-SAP-3308',recordType:'production_batch',displayName:'Jersey batch 3308',attributes:{productionOrder:'PRD-3308',materialSku:'MAT-SAP-1001',quantity:2400,plant:'IN-TIR-01',batch:'B-3308'},review:true}
 ],
 oracle:[
  {sourceId:'ITEM-ORA-220',recordType:'material',displayName:'Recycled polyester fleece',attributes:{itemNumber:'ITEM-ORA-220',composition:'65% recycled polyester / 35% cotton',primaryUom:'KG',inventoryOrganization:'IN-BLR'}},
  {sourceId:'SUP-ORA-044',recordType:'supplier',displayName:'Sahyadri Fibre Partners',attributes:{supplierNumber:'SUP-ORA-044',country:'India',city:'Bengaluru',supplierStatus:'qualified'}},
  {sourceId:'PO-ORA-99018',recordType:'purchase_order',displayName:'Purchase order 99018',attributes:{orderNumber:'99018',supplierNumber:'SUP-ORA-044',orderedQuantity:1800,purchaseUnit:'KG',currencyCode:'INR',promisedDate:'2026-12-22'}},
  {sourceId:'WO-ORA-180',recordType:'production_batch',displayName:'Fleece work order 180',attributes:{workOrderNumber:'WO-180',itemId:'ITEM-ORA-220',plannedQuantity:1800,organization:'IN-BLR',lotNumber:'LOT-180'}}
 ],
 dynamics:[
  {sourceId:'D365-P-882',recordType:'material',displayName:'Linen woven fabric',attributes:{productNumber:'D365-P-882',composition:'100% flax linen',baseUnit:'M',plant:'IN-CHN'}},
  {sourceId:'D365-V-019',recordType:'supplier',displayName:'Coastal Linen Works',attributes:{vendorAccount:'D365-V-019',countryRegionId:'India',city:'Chennai',supplierStatus:'active'}},
  {sourceId:'D365-PO-4102',recordType:'purchase_order',displayName:'Purchase order 4102',attributes:{purchaseOrderNumber:'4102',orderAccount:'D365-V-019',quantity:5200,uom:'M',currencyCode:'INR',deliveryDate:'2026-12-26'}},
  {sourceId:'D365-WO-090',recordType:'production_batch',displayName:'Linen finishing run 090',attributes:{workOrderNumber:'WO-090',itemNumber:'D365-P-882',scheduledQuantity:5200,site:'IN-CHN',batchNumber:'LN-090'}}
 ],
 salesforce:[
  {sourceId:'SF-ACC-101',recordType:'buyer_account',displayName:'Northstar Apparel Group',attributes:{accountNumber:'ACC-101',billingCountry:'Germany',industry:'Apparel',customerTier:'Strategic'}},
  {sourceId:'SF-CON-208',recordType:'contact',displayName:'Maya Fischer',attributes:{accountId:'SF-ACC-101',title:'Sourcing Director',email:'maya.fischer@example.invalid',department:'Sourcing'}},
  {sourceId:'SF-OPP-552',recordType:'opportunity',displayName:'EU traceability programme',attributes:{accountId:'SF-ACC-101',stage:'Qualification',amount:85000,currencyIsoCode:'EUR',closeDate:'2027-02-15'}}
 ]
};

export function integrationRetryDelayMs(attempt:number):number {
 return Math.min(5_000 * (2 ** Math.max(0,attempt-1)), 15 * 60_000);
}
export function isRetryableIntegrationError(code:string):boolean {
 return ['SIMULATED_PROVIDER_TIMEOUT','PROVIDER_TIMEOUT','PROVIDER_RATE_LIMIT','PROVIDER_UNAVAILABLE','WORKER_INTERRUPTED','JOB_TIMEOUT'].includes(code);
}

@Injectable()
export class IntegrationSyncWorker implements OnModuleInit,OnModuleDestroy {
 private readonly logger=new Logger(IntegrationSyncWorker.name);
 private readonly workerId=randomUUID();
 private timer:NodeJS.Timeout|undefined;
 private heartbeat:NodeJS.Timeout|undefined;
 private polling=false;
 constructor(private readonly db:DatabaseService,private readonly providerAdapters:ProductionProviderAdapterService){}
 onModuleInit(){
  if(process.env.NODE_ENV==='test'||process.env.INTEGRATION_SYNC_WORKER_ENABLED==='false')return;
  this.timer=setInterval(()=>void this.poll(),Number(process.env.INTEGRATION_SYNC_POLL_MS||1500));
  this.timer.unref?.();
  void this.poll();
 }
 onModuleDestroy(){if(this.timer)clearInterval(this.timer);if(this.heartbeat)clearInterval(this.heartbeat);}
 private async poll(){
  if(this.polling)return;this.polling=true;
  try{
   const job=await this.db.transaction(null,null,async(client)=>{
    await client.query("SELECT set_config('app.integration_worker','true',true)");
    const result=await client.query<ClaimedJob>('SELECT * FROM claim_integration_sync_job($1,120)',[this.workerId]);
    return result.rows[0]??null;
   });
   if(job)await this.execute(job);
  }catch(error){this.logger.error('Integration sync queue poll failed',error instanceof Error?error.stack:String(error));}
  finally{this.polling=false;}
 }
 private async execute(job:ClaimedJob){
  const timeoutMs=Number(process.env.INTEGRATION_SYNC_JOB_TIMEOUT_MS||300000);
  const abortController=new AbortController();
  const timeout=setTimeout(()=>abortController.abort(),timeoutMs);timeout.unref?.();
  this.heartbeat=setInterval(()=>void this.touch(job),30_000);this.heartbeat.unref?.();
  try{
   if(job.attempt_count>job.max_attempts)throw Object.assign(new Error('Worker lease expired after the retry budget was exhausted.'),{code:'WORKER_INTERRUPTED'});
   if(job.job_type==='provider_sync'){
    await this.executeProviderSync(job,abortController.signal);
    return;
   }
   const run=await this.db.transaction(null,job.workspace_id,async(client)=>{
    const result=await client.query<{scenario:string;provider:Provider}>(
     `SELECT r.scenario,c.provider FROM integration_sync_runs r JOIN integration_connections c
      ON c.id=r.connection_id AND c.workspace_id=r.workspace_id
      WHERE r.id=$1 AND r.workspace_id=$2 AND r.connection_id=$3`,
     [job.run_id,job.workspace_id,job.connection_id]);
    return result.rows[0];
   });
   if(!run)throw Object.assign(new Error('Sync run or connection no longer exists.'),{code:'SYNC_CONTEXT_MISSING',retryable:false});
   await this.db.transaction(null,job.workspace_id,async(client)=>{
    await client.query(`UPDATE integration_sync_runs SET status='running',started_at=COALESCE(started_at,now()),attempts=$4,progress_message=$3
      WHERE id=$1 AND workspace_id=$2`,[job.run_id,job.workspace_id,`Worker attempt ${job.attempt_count} started`,job.attempt_count]);
    await client.query(`INSERT INTO integration_sync_attempts(workspace_id,run_id,attempt_number,status,error_code,error_message,finished_at)
      VALUES ($1,$2,$3,'retryable_error','ATTEMPT_IN_PROGRESS','Worker attempt is currently executing.',NULL)
      ON CONFLICT (workspace_id,run_id,attempt_number) DO NOTHING`,[job.workspace_id,job.run_id,job.attempt_count]);
   });
   if(run.scenario==='failure'||(run.scenario==='partial'&&job.attempt_count===1)){
    const code=run.scenario==='failure'?'SIMULATED_PROVIDER_TIMEOUT':'PROVIDER_UNAVAILABLE';
    throw Object.assign(new Error(run.scenario==='failure'?'Simulated provider timeout.':'Simulated transient provider response; retry scheduled.'),{code,retryable:true});
   }
   const records=fixtures[run.provider].map((record,index)=>run.scenario==='invalid'&&index===0?{...record,displayName:'   '}:record);
   let created=0,updated=0,duplicates=0,invalid=0,needsReview=0,failed=0,processed=0;
   for(const record of records){
    if(abortController.signal.aborted)throw Object.assign(new Error('Integration sync exceeded its configured execution timeout.'),{code:'JOB_TIMEOUT'});
    try{
     const result=await this.db.transaction(null,job.workspace_id,async(client)=>{
      if(run.scenario==='partial'&&record.review){
       await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
        VALUES ($1,$2,$3,$4,$5,$6,'needs_review',$7,$8::jsonb,'Held for manual review; not added to canonical records.')`,
        [job.workspace_id,job.run_id,job.connection_id,run.provider,record.recordType,record.sourceId,record.displayName,JSON.stringify(record.attributes)]);
       return 'needs_review' as const;
      }
      const missing:string[]=[];
      const required=record.recordType==='purchase_order'?['currency']:record.recordType==='contact'?['email']:record.recordType==='opportunity'?['currency']:[];
      for(const key of required)if(record.attributes[key]===undefined||record.attributes[key]===null||record.attributes[key]==='')missing.push(key);
      if(!record.displayName.trim())missing.unshift('name');
      if(missing.length){
       await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
        VALUES ($1,$2,$3,$4,$5,$6,'invalid',$7,$8::jsonb,$9)`,
        [job.workspace_id,job.run_id,job.connection_id,run.provider,record.recordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),`Missing required fields: ${missing.join(', ')}`]);
       return 'invalid' as const;
      }
      const key=[job.connection_id,run.provider,record.recordType,record.sourceId].join(':');
      const saved=await client.query(`INSERT INTO integration_records(workspace_id,connection_id,provider,record_type,source_record_type,source_id,display_name,attributes,idempotency_key,first_seen_run_id,last_seen_run_id)
       VALUES ($1,$2,$3,$4,$4,$5,$6,$7::jsonb,$8,$9,$9)
       ON CONFLICT (workspace_id,connection_id,record_type,source_id) DO UPDATE
       SET display_name=EXCLUDED.display_name,attributes=EXCLUDED.attributes,last_seen_run_id=EXCLUDED.last_seen_run_id,updated_at=now()
       WHERE integration_records.display_name IS DISTINCT FROM EXCLUDED.display_name OR integration_records.attributes IS DISTINCT FROM EXCLUDED.attributes
       RETURNING id,(xmax=0) AS inserted`,
       [job.workspace_id,job.connection_id,run.provider,record.recordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),key,job.run_id]);
      const wasSaved=Boolean(saved.rows[0]);const outcome=wasSaved?(saved.rows[0].inserted===true?'created':'updated'):'duplicate';
      await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
       [job.workspace_id,job.run_id,job.connection_id,run.provider,record.recordType,record.sourceId,outcome,record.displayName,JSON.stringify(record.attributes),wasSaved?null:'Identical source record already exists; skipped by idempotency key.']);
      return outcome as 'created'|'updated'|'duplicate';
     });
     if(result==='created')created++;else if(result==='updated')updated++;else if(result==='duplicate')duplicates++;else if(result==='invalid')invalid++;else needsReview++;
    }catch(error){
     failed++;
     await this.db.transaction(null,job.workspace_id,async(client)=>{
      await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
       VALUES ($1,$2,$3,$4,$5,$6,'failed',$7,$8::jsonb,$9)`,
       [job.workspace_id,job.run_id,job.connection_id,run.provider,record.recordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),error instanceof Error?error.message:'Record processing failed']);
     });
    }
    processed++;
    await this.db.transaction(null,job.workspace_id,async(client)=>{
     await client.query(`UPDATE integration_sync_runs SET processed_records=$3,progress_percent=$4,
       records_read=$10,records_created=$5,records_updated=$6,records_skipped=$7,error_summary=$8,
       progress_message=$9 WHERE id=$1 AND workspace_id=$2`,
       [job.run_id,job.workspace_id,processed,Math.round(processed/records.length*100),created,updated,duplicates+invalid+needsReview+failed,failed?`${failed} record(s) failed independently.`:null,`Processed ${processed} of ${records.length} records`,records.length]);
    });
   }
   if(abortController.signal.aborted)throw Object.assign(new Error('Integration sync exceeded its configured execution timeout.'),{code:'JOB_TIMEOUT'});
   await this.db.transaction(null,job.workspace_id,async(client)=>{
    const skipped=duplicates+invalid+needsReview+failed;
    await client.query(`UPDATE integration_sync_runs SET status='succeeded',progress_percent=100,processed_records=$3,
      records_read=$3,records_created=$4,records_updated=$5,records_skipped=$6,duplicates=$7,invalid_records=$8,
      needs_review=$9,attempts=$10,finished_at=now(),progress_message=CASE WHEN $6>0 THEN 'Sync completed with skipped or held records' ELSE 'Sync completed' END
      WHERE id=$1 AND workspace_id=$2`,
      [job.run_id,job.workspace_id,processed,created,updated,skipped,duplicates,invalid,needsReview,job.attempt_count]);
    await client.query(`UPDATE integration_sync_jobs SET status='succeeded',locked_by=NULL,locked_at=NULL,heartbeat_at=NULL,
      completed_at=now(),updated_at=now(),last_error_code=NULL,last_error_message=NULL
      WHERE id=$1 AND workspace_id=$2`,[job.id,job.workspace_id]);
    await client.query(`UPDATE integration_sync_attempts SET status='succeeded',error_code=NULL,error_message=NULL,finished_at=now()
      WHERE workspace_id=$1 AND run_id=$2 AND attempt_number=$3`,[job.workspace_id,job.run_id,job.attempt_count]);
   });
  }catch(error){
   const code=(error as {code?:string})?.code||'WORKER_INTERRUPTED';
   const message=error instanceof Error?error.message:'Integration worker failed.';
   const retryable=isRetryableIntegrationError(code);
   const retry=retryable&&job.attempt_count<job.max_attempts;
   const providerRetryAfter=Number((error as {retryAfter?:number})?.retryAfter)||0;
   const delay=providerRetryAfter>0?Math.min(providerRetryAfter,60*60_000):integrationRetryDelayMs(job.attempt_count);
   await this.db.transaction(null,job.workspace_id,async(client)=>{
    await client.query(`UPDATE integration_sync_attempts SET status=$4,error_code=$5,error_message=$6,finished_at=now()
      WHERE workspace_id=$1 AND run_id=$2 AND attempt_number=$3`,
      [job.workspace_id,job.run_id,job.attempt_count,retry?'retryable_error':'failed',code,message]);
    await client.query(`UPDATE integration_sync_jobs SET status=$3,available_at=CASE WHEN $3='retry_wait' THEN now()+($4::text||' milliseconds')::interval ELSE available_at END,
      retry_count=retry_count+CASE WHEN $3='retry_wait' THEN 1 ELSE 0 END,locked_by=NULL,locked_at=NULL,heartbeat_at=NULL,
      last_error_code=$5,last_error_message=$6,updated_at=now(),completed_at=CASE WHEN $3='failed' THEN now() ELSE NULL END
      WHERE id=$1 AND workspace_id=$2`,
      [job.id,job.workspace_id,retry?'retry_wait':'failed',delay,code,message]);
    await client.query(`UPDATE integration_sync_runs SET status=CASE WHEN $3='retry_wait' THEN 'queued' ELSE 'failed' END,
      attempts=$4,retry_count=retry_count+CASE WHEN $3='retry_wait' THEN 1 ELSE 0 END,
      error_code=$5,error_summary=$6,progress_message=CASE WHEN $3='retry_wait' THEN 'Retry scheduled by worker' ELSE 'Worker stopped after retry budget' END,
      finished_at=CASE WHEN $3='failed' THEN now() ELSE NULL END
      WHERE id=$1 AND workspace_id=$2`,
      [job.run_id,job.workspace_id,retry?'retry_wait':'failed',job.attempt_count,code,message]);
   });
   this.logger.warn(`Sync job ${job.id} ${retry?'scheduled for retry':'failed'}: ${message}`);
  }finally{clearTimeout(timeout);if(this.heartbeat)clearInterval(this.heartbeat);this.heartbeat=undefined;}
 }
 private async executeProviderSync(job:ClaimedJob,signal:AbortSignal){
  const connection=await this.db.transaction(null,job.workspace_id,async(client)=>{
   const result=await client.query<{provider:Provider;status:string}>(`SELECT provider,status FROM integration_connections
    WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL`,[job.connection_id,job.workspace_id]);
   return result.rows[0]||null;
  });
  if(!connection||connection.status!=='connected')throw Object.assign(new Error('Provider connection is no longer active.'),{code:'SYNC_CONTEXT_MISSING'});
  await this.db.transaction(null,job.workspace_id,async(client)=>{
   await client.query(`UPDATE integration_sync_runs SET status='running',started_at=COALESCE(started_at,now()),
    attempts=$3,progress_message='Authenticating and reading provider records'
    WHERE id=$1 AND workspace_id=$2`,[job.run_id,job.workspace_id,job.attempt_count]);
   await client.query(`INSERT INTO integration_sync_attempts(workspace_id,run_id,attempt_number,status,error_code,error_message,finished_at)
    VALUES ($1,$2,$3,'retryable_error','ATTEMPT_IN_PROGRESS','Production provider sync is currently executing.',NULL)
    ON CONFLICT (workspace_id,run_id,attempt_number) DO NOTHING`,[job.workspace_id,job.run_id,job.attempt_count]);
  });
  const records=await this.providerAdapters.sync(job.workspace_id,job.connection_id,signal);
  let created=0,updated=0,duplicates=0,invalid=0,failed=0,processed=0;
  for(const record of records){
   if(signal.aborted)throw Object.assign(new Error('Provider sync exceeded its configured execution timeout.'),{code:'JOB_TIMEOUT'});
   try{
    const outcome=await this.db.transaction(null,job.workspace_id,async(client)=>{
     const required=record.recordType==='purchase_order'?['currency']:record.recordType==='contact'?['email']:record.recordType==='opportunity'?['currency']:[];
     const missing=required.filter(key=>record.attributes[key]===undefined||record.attributes[key]===null||record.attributes[key]==='');
     if(!record.displayName.trim())missing.unshift('name');
     if(!record.sourceId.trim())missing.unshift('sourceId');
     if(missing.length){
      await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
       VALUES ($1,$2,$3,$4,$5,$6,'invalid',$7,$8::jsonb,$9)`,
       [job.workspace_id,job.run_id,job.connection_id,connection.provider,record.sourceRecordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),`Missing required fields: ${missing.join(', ')}`]);
      return 'invalid' as const;
     }
     const key=[job.connection_id,connection.provider,record.recordType,record.sourceId].join(':');
     const saved=await client.query(`INSERT INTO integration_records(workspace_id,connection_id,provider,record_type,source_record_type,source_id,display_name,attributes,idempotency_key,first_seen_run_id,last_seen_run_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$10)
      ON CONFLICT (workspace_id,connection_id,record_type,source_id) DO UPDATE
      SET display_name=EXCLUDED.display_name,attributes=EXCLUDED.attributes,source_record_type=EXCLUDED.source_record_type,last_seen_run_id=EXCLUDED.last_seen_run_id,updated_at=now()
      WHERE integration_records.display_name IS DISTINCT FROM EXCLUDED.display_name OR integration_records.attributes IS DISTINCT FROM EXCLUDED.attributes
      RETURNING id,(xmax=0) AS inserted`,
      [job.workspace_id,job.connection_id,connection.provider,record.recordType,record.sourceRecordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),key,job.run_id]);
     const wasSaved=Boolean(saved.rows[0]);const result=wasSaved?(saved.rows[0].inserted===true?'created':'updated'):'duplicate';
     await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
      [job.workspace_id,job.run_id,connection.provider,record.sourceRecordType,record.sourceId,result,record.displayName,JSON.stringify(record.attributes),wasSaved?null:'Identical source record already exists; skipped by idempotency key.']);
     return result as 'created'|'updated'|'duplicate';
    });
    if(outcome==='created')created++;else if(outcome==='updated')updated++;else if(outcome==='duplicate')duplicates++;else invalid++;
   }catch(error){
    failed++;
    await this.db.transaction(null,job.workspace_id,async(client)=>{
     await client.query(`INSERT INTO integration_sync_record_events(workspace_id,run_id,connection_id,provider,source_record_type,source_id,outcome,display_name,payload,message)
      VALUES ($1,$2,$3,$4,$5,$6,'failed',$7,$8::jsonb,$9)`,
      [job.workspace_id,job.run_id,job.connection_id,connection.provider,record.sourceRecordType,record.sourceId,record.displayName,JSON.stringify(record.attributes),error instanceof Error?error.message:'Record mapping failed']);
    });
   }
   processed++;
   await this.db.transaction(null,job.workspace_id,async(client)=>{
    await client.query(`UPDATE integration_sync_runs SET records_read=$3,processed_records=$3,progress_percent=$4,
     records_created=$5,records_updated=$6,records_skipped=$7,duplicates=$8,invalid_records=$9,
     error_summary=$10,progress_message=$11 WHERE id=$1 AND workspace_id=$2`,
     [job.run_id,job.workspace_id,processed,records.length?Math.round(processed/records.length*100):100,created,updated,duplicates+invalid+failed,duplicates,invalid,failed?`${failed} record(s) failed independently.`:null,`Mapped ${processed} of ${records.length} provider records`]);
   });
  }
  if(signal.aborted)throw Object.assign(new Error('Provider sync exceeded its configured execution timeout.'),{code:'JOB_TIMEOUT'});
  await this.db.transaction(null,job.workspace_id,async(client)=>{
   await client.query(`UPDATE integration_sync_runs SET status='succeeded',progress_percent=100,processed_records=$3,records_read=$3,
    records_created=$4,records_updated=$5,records_skipped=$6,duplicates=$7,invalid_records=$8,attempts=$9,
    finished_at=now(),progress_message='Production provider sync completed'
    WHERE id=$1 AND workspace_id=$2`,
    [job.run_id,job.workspace_id,processed,created,updated,duplicates+invalid+failed,duplicates,invalid,job.attempt_count]);
   await client.query(`UPDATE integration_sync_jobs SET status='succeeded',locked_by=NULL,locked_at=NULL,heartbeat_at=NULL,
    completed_at=now(),updated_at=now(),last_error_code=NULL,last_error_message=NULL WHERE id=$1 AND workspace_id=$2`,[job.id,job.workspace_id]);
   await client.query(`UPDATE integration_sync_attempts SET status='succeeded',error_code=NULL,error_message=NULL,finished_at=now()
    WHERE workspace_id=$1 AND run_id=$2 AND attempt_number=$3`,[job.workspace_id,job.run_id,job.attempt_count]);
  });
 }
 private async touch(job:ClaimedJob){
  try{await this.db.transaction(null,null,async(client)=>{
   await client.query("SELECT set_config('app.integration_worker','true',true)");
   await client.query(`UPDATE integration_sync_jobs SET heartbeat_at=now(),locked_at=now(),updated_at=now()
    WHERE id=$1 AND workspace_id=$2 AND locked_by=$3 AND status='running'`,[job.id,job.workspace_id,this.workerId]);
  });}catch(error){this.logger.warn(`Could not heartbeat sync job ${job.id}: ${String(error)}`);}
 }
 private async finishUnsupportedProviderJob(job:ClaimedJob){
  await this.db.transaction(null,job.workspace_id,async(client)=>{
   const message='Live provider adapter is not installed yet. Configure a provider adapter before requesting a production sync.';
   await client.query(`UPDATE integration_sync_runs SET status='failed',attempts=$4,error_code='PROVIDER_ADAPTER_NOT_AVAILABLE',
    error_summary=$3,progress_message='Live adapter unavailable',finished_at=now()
    WHERE id=$1 AND workspace_id=$2`,[job.run_id,job.workspace_id,message,job.attempt_count]);
   await client.query(`UPDATE integration_sync_jobs SET status='failed',last_error_code='PROVIDER_ADAPTER_NOT_AVAILABLE',
    last_error_message=$3,locked_by=NULL,locked_at=NULL,heartbeat_at=NULL,completed_at=now(),updated_at=now()
    WHERE id=$1 AND workspace_id=$2`,[job.id,job.workspace_id,message]);
  });
 }
}