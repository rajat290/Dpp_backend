import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ProductionProviderAdapterService } from '../src/integration-provider-adapters.service';
import type { DatabaseService } from '../src/database/database.service';

const adapter=new ProductionProviderAdapterService({} as DatabaseService);
type AdapterInternals={
 endpoint(provider:'sap'|'oracle'|'dynamics'|'salesforce',domain:string,config?:Record<string,unknown>):{path:string;kind:string;sourceType:string;query?:string}|null;
 mapRecord(provider:'sap'|'oracle'|'dynamics'|'salesforce',domain:string,row:Record<string,unknown>,config?:Record<string,unknown>):{sourceId:string;recordType:string;sourceRecordType:string;displayName:string;attributes:Record<string,unknown>}|null;
 readCollection(provider:'sap'|'oracle'|'dynamics'|'salesforce',spec:{path:string;kind:any;sourceType:string;query?:string},ctx:{baseUrl:string;token:{access_token:string;token_type:string};signal?:AbortSignal},config?:Record<string,unknown>):Promise<Record<string,unknown>[]>;
};
const internals=adapter as unknown as AdapterInternals;

test('SAP maps product, supplier and purchase-order fields to FibraTrace records',()=>{
 const material=internals.mapRecord('sap','materials',{Product:'MAT-01',ProductDescription:'Organic cotton jersey',BaseUnit:'KG',Plant:'TIR-01'});
 const supplier=internals.mapRecord('sap','suppliers',{Supplier:'SUP-02',SupplierName:'Kaveri Mills',Country:'IN',CityName:'Coimbatore'});
 const order=internals.mapRecord('sap','purchase_orders',{PurchaseOrder:'450001',Supplier:'SUP-02',OrderQuantity:1200,DocumentCurrency:'INR'});
 assert.equal(material?.sourceId,'MAT-01');assert.equal(material?.recordType,'material');assert.equal(material?.attributes.baseUnit,'KG');
 assert.equal(supplier?.sourceId,'SUP-02');assert.equal(supplier?.attributes.country,'IN');
 assert.equal(order?.sourceId,'450001');assert.equal(order?.attributes.currency,'INR');
});

test('Oracle and Dynamics 365 map ERP-specific source fields',()=>{
 const oracle=internals.mapRecord('oracle','purchase_orders',{OrderNumber:'880031',Supplier:'SUP-1',OrderedQuantity:450,PurchaseUnit:'KG',CurrencyCode:'INR'});
 const dynamics=internals.mapRecord('dynamics','suppliers',{VendorAccountNumber:'V-100',VendorName:'Coastal Mills',CountryRegionId:'IN'});
 assert.equal(oracle?.attributes.orderNumber,'880031');assert.equal(oracle?.attributes.quantity,450);
 assert.equal(dynamics?.sourceId,'V-100');assert.equal(dynamics?.displayName,'Coastal Mills');
});

test('Salesforce maps accounts, contacts and opportunities into CRM record types',()=>{
 const account=internals.mapRecord('salesforce','buyer_accounts',{Id:'001A',Name:'Northstar',AccountNumber:'A-1',BillingCountry:'DE'});
 const contact=internals.mapRecord('salesforce','contacts',{Id:'003A',Name:'Maya Fischer',AccountId:'001A',Email:'maya@example.invalid',Title:'Sourcing'});
 const opportunity=internals.mapRecord('salesforce','opportunities',{Id:'006A',Name:'Traceability rollout',AccountId:'001A',Amount:50000,CurrencyIsoCode:'EUR'});
 assert.equal(account?.recordType,'buyer_account');assert.equal(account?.attributes.country,'DE');
 assert.equal(contact?.recordType,'contact');assert.equal(contact?.attributes.email,'maya@example.invalid');
 assert.equal(opportunity?.recordType,'opportunity');assert.equal(opportunity?.attributes.currency,'EUR');
});

test('provider API versions are connection-specific and do not leak between tenants',()=>{
 assert.equal(internals.endpoint('salesforce','opportunities',{apiVersion:'62.0'})?.path,'/services/data/v62.0/query');
 assert.equal(internals.endpoint('salesforce','opportunities',{})?.path,'/services/data/v60.0/query');
 assert.equal(internals.endpoint('oracle','materials',{apiVersion:'11.13.18.06'})?.path,'/fscmRestApi/resources/11.13.18.06/items');
});

test('Salesforce nextRecordsUrl pagination fetches every page from the same instance',async()=>{
 const original=globalThis.fetch;const requested:string[]=[];
 globalThis.fetch=async(input)=>{const url=String(input);requested.push(url);const body=requested.length===1?{records:[{Id:'001A',Name:'First'}],nextRecordsUrl:'/services/data/v60.0/query/next'}:{records:[{Id:'001B',Name:'Second'}]};return new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json'}});};
 try{
  const rows=await internals.readCollection('salesforce',{path:'/services/data/v60.0/query',kind:'buyer_account',sourceType:'Account',query:'SELECT Id, Name FROM Account'},{baseUrl:'https://example.my.salesforce.com',token:{access_token:'test-token',token_type:'Bearer'}});
  assert.equal(rows.length,2);assert.equal(requested.length,2);assert.ok(requested.every(url=>new URL(url).origin==='https://example.my.salesforce.com'));
 }finally{globalThis.fetch=original;}
});

test('Oracle offset pagination continues when the provider returns a short page with hasMore',async()=>{
 const original=globalThis.fetch;const requested:string[]=[];
 globalThis.fetch=async(input)=>{const url=new URL(String(input));requested.push(url.toString());const offset=Number(url.searchParams.get('offset'));const body=offset===0?{items:Array.from({length:75},(_,i)=>({ItemNumber:String(i)})),hasMore:true}:{items:[{ItemNumber:'75'}],hasMore:false};return new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json'}});};
 try{
  const rows=await internals.readCollection('oracle',{path:'/fscmRestApi/resources/11.13.18.05/items',kind:'material',sourceType:'items'},{baseUrl:'https://example.fa.ocs.oraclecloud.com',token:{access_token:'test-token',token_type:'Bearer'}});
  assert.equal(rows.length,76);assert.equal(requested.length,2);assert.equal(new URL(requested[1]).searchParams.get('offset'),'75');
 }finally{globalThis.fetch=original;}
});

test('expired OAuth credentials refresh securely and persist rotated refresh tokens',async()=>{
 const originalFetch=globalThis.fetch;
 const originalEnv={key:process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY,id:process.env.INTEGRATION_SAP_CLIENT_ID,secret:process.env.INTEGRATION_SAP_CLIENT_SECRET,url:process.env.INTEGRATION_SAP_TOKEN_URL};
 const key=randomBytes(32);process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY=key.toString('base64');
 process.env.INTEGRATION_SAP_CLIENT_ID='test-client';process.env.INTEGRATION_SAP_CLIENT_SECRET='test-secret';
 process.env.INTEGRATION_SAP_TOKEN_URL='https://oauth.example.test/token';
 const initial={access_token:'expired-access',refresh_token:'old-refresh',token_type:'Bearer',instance_url:'https://tenant.example.test',id:null};
 const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',key,iv);
 const encrypted=Buffer.concat([cipher.update(JSON.stringify(initial),'utf8'),cipher.final()]);
 const sealed=[iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.');
 let persisted:{ciphertext:string;expiry:Date|null}|null=null;
 const fakeDb={transaction:async(_principal:unknown,_workspace:string,fn:(client:{query:(sql:string,values:unknown[])=>Promise<void>})=>Promise<unknown>)=>fn({query:async(_sql:string,values:unknown[])=>{persisted={ciphertext:String(values[2]),expiry:values[3] as Date|null};}})};
 const service=new ProductionProviderAdapterService(fakeDb as unknown as DatabaseService);
 const internal=service as unknown as {getFreshToken:(workspace:string,connection:string,context:Record<string,unknown>)=>Promise<{access_token:string;refresh_token:string|null;instance_url:string|null}>};
 globalThis.fetch=async(_input,init)=>{
  const body=String(init?.body||'');
  assert.match(body,/grant_type=refresh_token/);assert.match(body,/refresh_token=old-refresh/);
  return new Response(JSON.stringify({access_token:'new-access',refresh_token:'rotated-refresh',token_type:'Bearer',expires_in:3600}),{status:200,headers:{'Content-Type':'application/json'}});
 };
 try{
  const fresh=await internal.getFreshToken('workspace-e2e','connection-e2e',{
   provider:'sap',environment:'production',provider_config:{},granted_scopes:['API_PRODUCT_SRV'],token_payload_ciphertext:sealed,
   token_expires_at:new Date(Date.now()-60_000),instance_url:'https://tenant.example.test'
  });
  assert.equal(fresh.access_token,'new-access');
  assert.equal(fresh.refresh_token,'rotated-refresh');
  assert.ok(persisted,'rotated token must be persisted');
  const [storedIv,storedTag,storedData]=persisted!.ciphertext.split('.');
  const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(storedIv,'base64url'));
  decipher.setAuthTag(Buffer.from(storedTag,'base64url'));
  const stored=JSON.parse(Buffer.concat([decipher.update(Buffer.from(storedData,'base64url')),decipher.final()]).toString('utf8'));
  assert.equal(stored.refresh_token,'rotated-refresh','rotated refresh token is encrypted at rest');
  assert.ok(persisted!.expiry instanceof Date,'new token expiry is persisted');
 }finally{
  globalThis.fetch=originalFetch;
  if(originalEnv.key===undefined)delete process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;else process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY=originalEnv.key;
  if(originalEnv.id===undefined)delete process.env.INTEGRATION_SAP_CLIENT_ID;else process.env.INTEGRATION_SAP_CLIENT_ID=originalEnv.id;
  if(originalEnv.secret===undefined)delete process.env.INTEGRATION_SAP_CLIENT_SECRET;else process.env.INTEGRATION_SAP_CLIENT_SECRET=originalEnv.secret;
  if(originalEnv.url===undefined)delete process.env.INTEGRATION_SAP_TOKEN_URL;else process.env.INTEGRATION_SAP_TOKEN_URL=originalEnv.url;
 }
});
