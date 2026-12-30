import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createDecipheriv, createCipheriv, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { DatabaseService } from './database/database.service';

export type IntegrationProvider = 'sap'|'oracle'|'dynamics'|'salesforce';
export type CanonicalProviderType = 'material'|'supplier'|'purchase_order'|'production_batch'|'buyer_account'|'contact'|'opportunity';
export type CanonicalProviderRecord = {
  sourceId:string;
  recordType:CanonicalProviderType;
  sourceRecordType:string;
  displayName:string;
  attributes:Record<string,string|number|boolean|null>;
};
type ConnectionContext = {
  provider:IntegrationProvider;
  environment:string;
  instance_url:string|null;
  selected_domains:unknown;
  provider_config:Record<string,unknown>;
  token_payload_ciphertext:string;
  token_expires_at:Date|null;
  granted_scopes:string[];
};
type TokenSet = {
  access_token:string;
  refresh_token:string|null;
  token_type:string;
  instance_url:string|null;
  id:string|null;
};
type ProviderPage = {items?:unknown[];records?:unknown[];value?:unknown[];d?:{results?:unknown[];__next?:string};'@odata.nextLink'?:string;hasMore?:boolean;count?:number;links?:Array<{rel?:string;href?:string}>;nextRecordsUrl?:string};
type RequestContext = {baseUrl:string;token:TokenSet;signal?:AbortSignal};
const providerEnv=(provider:IntegrationProvider,key:string)=>`INTEGRATION_${provider.toUpperCase()}_${key}`;
const PAGE_SIZE=100;
const MAX_PAGES=1000;

function encryptionKey():Buffer {
 const value=process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
 if(!value)throw new ServiceUnavailableException('Provider token encryption is not configured.');
 const key=Buffer.from(value,'base64');
 if(key.length!==32)throw new ServiceUnavailableException('Provider token encryption key must be base64-encoded 32 bytes.');
 return key;
}
function decrypt(value:string):TokenSet {
 const [iv,tag,data]=value.split('.');
 if(!iv||!tag||!data)throw new Error('Stored provider credential is malformed.');
 const decipher=createDecipheriv('aes-256-gcm',encryptionKey(),Buffer.from(iv,'base64url'));
 decipher.setAuthTag(Buffer.from(tag,'base64url'));
 return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8')) as TokenSet;
}
function encrypt(value:TokenSet):string {
 const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',encryptionKey(),iv);
 const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
 return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.');
}
function safeHost(hostValue:string):boolean {
 const host=hostValue.startsWith('[')&&hostValue.endsWith(']')?hostValue.slice(1,-1):hostValue;
 const lower=host.toLowerCase();
 if(lower==='localhost'||lower.endsWith('.localhost')||lower.endsWith('.local')||lower.endsWith('.internal'))return false;
 const version=isIP(lower);
 if(version===4){
  const p=lower.split('.').map(Number);
  if(p[0]===10||p[0]===127||p[0]===0||p[0]>=224||p[0]===169&&p[1]===254||p[0]===172&&p[1]>=16&&p[1]<=31||p[0]===192&&p[1]===168||p[0]===100&&p[1]>=64&&p[1]<=127||p[0]===198&&(p[1]===18||p[1]===19))return false;
 }
 if(version===6&&(lower==='::1'||lower==='::'||lower.startsWith('fc')||lower.startsWith('fd')||lower.startsWith('fe80:')||lower.startsWith('::ffff:')&&!safeHost(lower.slice(7))))return false;
 return true;
}
export async function validateProviderBaseUrl(value:string):Promise<string>{
 let parsed:URL;try{parsed=new URL(value)}catch{throw new Error('Provider instance URL is missing or invalid.');}
 if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.search||parsed.hash||!safeHost(parsed.hostname))throw new Error('Provider instance URL must be a public HTTPS origin without credentials, query parameters or fragments.');
 if(!isIP(parsed.hostname)){
  const host=parsed.hostname.startsWith('[')&&parsed.hostname.endsWith(']')?parsed.hostname.slice(1,-1):parsed.hostname;
  const addresses=await lookup(host,{all:true,verbatim:true}).catch(()=>[]);
  if(addresses.length&&addresses.some(item=>!safeHost(item.address)))throw new Error('Provider instance URL resolves to a private or reserved network address.');
 }
 return parsed.origin;
}
function text(value:unknown):string|null {
 if(typeof value==='string'&&value.trim())return value.trim();
 if(typeof value==='number'||typeof value==='boolean')return String(value);
 return null;
}
function first(row:Record<string,unknown>,keys:string[]):unknown {
 for(const key of keys){const value=row[key];if(value!==undefined&&value!==null&&value!=='')return value;}
 return null;
}
function numeric(value:unknown):number|null {const n=Number(value);return value===null||value===undefined||value===''||!Number.isFinite(n)?null:n;}
function objectRows(body:ProviderPage):unknown[] {
 if(Array.isArray(body.value))return body.value;
 if(Array.isArray(body.items))return body.items;
 if(Array.isArray(body.records))return body.records;
 if(Array.isArray(body.d?.results))return body.d.results;
 return [];
}
function nextLink(body:ProviderPage):string|null {
 return body['@odata.nextLink']||body.d?.__next||body.nextRecordsUrl||body.links?.find(link=>link.rel==='next')?.href||null;
}
function parseRetryAfter(value:string|null):number {
 if(!value)return 1000;
 const seconds=Number(value);if(Number.isFinite(seconds))return Math.max(250,Math.min(seconds*1000,60_000));
 const date=Date.parse(value);return Number.isFinite(date)?Math.max(250,Math.min(date-Date.now(),60_000)):1000;
}

@Injectable()
export class ProductionProviderAdapterService {
 private readonly logger=new Logger(ProductionProviderAdapterService.name);
 constructor(private readonly db:DatabaseService){}

 async sync(workspaceId:string,connectionId:string,signal?:AbortSignal):Promise<CanonicalProviderRecord[]>{
  const context=await this.db.transaction(null,workspaceId,async(client)=>{
   const result=await client.query<ConnectionContext>(`SELECT c.provider,c.environment,c.instance_url,c.selected_domains,c.provider_config,
      cr.token_payload_ciphertext,cr.token_expires_at,cr.granted_scopes
     FROM integration_connections c JOIN integration_credentials cr ON cr.connection_id=c.id AND cr.workspace_id=c.workspace_id
     WHERE c.id=$1 AND c.workspace_id=$2 AND c.disabled_at IS NULL AND c.status='connected'`,[connectionId,workspaceId]);
   return result.rows[0]||null;
  });
  if(!context)throw Object.assign(new Error('Connected provider credentials or connection context are missing.'),{code:'SYNC_CONTEXT_MISSING'});
  const provider=context.provider;
  const token=await this.getFreshToken(workspaceId,connectionId,context);
  const configuredUrl=context.instance_url||token.instance_url;
  if(!configuredUrl)throw Object.assign(new Error('Set the customer tenant or instance URL before starting a production sync.'),{code:'PROVIDER_INSTANCE_URL_REQUIRED'});
  const baseUrl=await validateProviderBaseUrl(configuredUrl);
  const domains=Array.isArray(context.selected_domains)?context.selected_domains.filter((v):v is string=>typeof v==='string'):[];
  const requestContext={baseUrl,token,signal};
  const records:CanonicalProviderRecord[]=[];
  for(const domain of domains){
   if(signal?.aborted)throw Object.assign(new Error('Provider sync timed out.'),{code:'JOB_TIMEOUT'});
   const spec=this.endpoint(provider,domain,context.provider_config);
   if(!spec)continue;
   const rows=await this.readCollection(provider,spec,requestContext,context.provider_config);
   for(const row of rows){const mapped=this.mapRecord(provider,domain,row,context.provider_config);if(mapped)records.push(mapped);}
  }
  return records;
 }

 private async getFreshToken(workspaceId:string,connectionId:string,context:ConnectionContext):Promise<TokenSet>{
  const token=decrypt(context.token_payload_ciphertext);
  const expires=context.token_expires_at?new Date(context.token_expires_at).getTime():0;
  if(!expires||expires>Date.now()+120_000)return token;
  if(!token.refresh_token)throw Object.assign(new Error('Provider access token has expired and no refresh token was issued. Re-authorize this connection.'),{code:'PROVIDER_REAUTH_REQUIRED'});
  const provider=context.provider;
  const tokenUrl=process.env[providerEnv(provider,'TOKEN_URL')]?.trim()||this.defaultTokenUrl(provider,context.environment,context.provider_config);
  if(!tokenUrl||new URL(tokenUrl).protocol!=='https:')throw Object.assign(new Error('Provider token endpoint is not configured as HTTPS.'),{code:'PROVIDER_TOKEN_ENDPOINT_MISSING'});
  const clientId=process.env[providerEnv(provider,'CLIENT_ID')]?.trim();
  const clientSecret=process.env[providerEnv(provider,'CLIENT_SECRET')]?.trim();
  if(!clientId||!clientSecret)throw Object.assign(new Error('Provider OAuth client configuration is incomplete.'),{code:'PROVIDER_OAUTH_NOT_CONFIGURED'});
  const body=new URLSearchParams({grant_type:'refresh_token',refresh_token:token.refresh_token,client_id:clientId,client_secret:clientSecret});
  if(Array.isArray(context.granted_scopes)&&context.granted_scopes.length)body.set('scope',context.granted_scopes.join(' '));
  const response=await fetch(tokenUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body,signal:AbortSignal.timeout(15_000),redirect:'error'});
  const payload=await response.json().catch(()=>({})) as Record<string,unknown>;
  if(!response.ok||typeof payload.access_token!=='string'){
   const code=response.status===429?'PROVIDER_RATE_LIMIT':response.status>=500?'PROVIDER_UNAVAILABLE':'PROVIDER_REAUTH_REQUIRED';
   throw Object.assign(new Error('Provider token refresh failed. Re-authorize the connection if the provider rejected the refresh token.'),{code,status:response.status,retryAfter:parseRetryAfter(response.headers.get('retry-after'))});
  }
  const refreshed:TokenSet={...token,access_token:payload.access_token,refresh_token:typeof payload.refresh_token==='string'?payload.refresh_token:token.refresh_token,token_type:typeof payload.token_type==='string'?payload.token_type:token.token_type,instance_url:typeof payload.instance_url==='string'?payload.instance_url:token.instance_url,id:typeof payload.id==='string'?payload.id:token.id};
  const expiresIn=Number(payload.expires_in);const expiry=Number.isFinite(expiresIn)&&expiresIn>0?new Date(Date.now()+expiresIn*1000):null;
  await this.db.transaction(null,workspaceId,async(client)=>{
   await client.query(`UPDATE integration_credentials SET token_payload_ciphertext=$3,token_expires_at=$4,updated_at=now()
    WHERE connection_id=$1 AND workspace_id=$2`,[connectionId,workspaceId,encrypt(refreshed),expiry]);
  });
  return refreshed;
 }

 private defaultTokenUrl(provider:IntegrationProvider,environment:string,providerConfig:Record<string,unknown>):string|null{
  if(provider==='dynamics'){
   const tenant=String(providerConfig.tenantId||process.env.INTEGRATION_DYNAMICS_TENANT_ID||'').trim();
   return tenant?`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`:null;
  }
  if(provider==='salesforce')return (environment==='sandbox'?'https://test.salesforce.com':'https://login.salesforce.com')+'/services/oauth2/token';
  return null;
 }

 private endpoint(provider:IntegrationProvider,domain:string,providerConfig:Record<string,unknown>={}):{path:string;kind:CanonicalProviderType;sourceType:string;query?:string}|null{
  const table:Record<IntegrationProvider,Record<string,{path:string;kind:CanonicalProviderType;sourceType:string;query?:string}>>={
   sap:{
    materials:{path:'/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product',kind:'material',sourceType:'A_Product'},
    suppliers:{path:'/sap/opu/odata/sap/API_BUSINESS_PARTNER/A_Supplier',kind:'supplier',sourceType:'A_Supplier'},
    purchase_orders:{path:'/sap/opu/odata/sap/API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrder',kind:'purchase_order',sourceType:'A_PurchaseOrder'},
    production_batches:{path:'/sap/opu/odata/sap/API_PRODUCTION_ORDER_2_SRV/A_ProductionOrder',kind:'production_batch',sourceType:'A_ProductionOrder'}
   },
   oracle:{
    materials:{path:'/fscmRestApi/resources/11.13.18.05/items',kind:'material',sourceType:'items'},
    suppliers:{path:'/fscmRestApi/resources/11.13.18.05/suppliers',kind:'supplier',sourceType:'suppliers'},
    purchase_orders:{path:'/fscmRestApi/resources/11.13.18.05/purchaseOrders',kind:'purchase_order',sourceType:'purchaseOrders'},
    work_orders:{path:'/fscmRestApi/resources/11.13.18.05/workOrders',kind:'production_batch',sourceType:'workOrders'},
    inventory:{path:'/fscmRestApi/resources/11.13.18.05/items',kind:'material',sourceType:'inventoryItems'}
   },
   dynamics:{
    products:{path:'/data/ReleasedProductsV2',kind:'material',sourceType:'ReleasedProductsV2'},
    suppliers:{path:'/data/VendorsV2',kind:'supplier',sourceType:'VendorsV2'},
    purchase_orders:{path:'/data/PurchaseOrderHeadersV2',kind:'purchase_order',sourceType:'PurchaseOrderHeadersV2'},
    inventory:{path:'/data/OnHandInventoryV2',kind:'material',sourceType:'OnHandInventoryV2'},
    production:{path:'/data/ProductionOrderHeaders',kind:'production_batch',sourceType:'ProductionOrderHeaders'}
   },
   salesforce:{
    buyer_accounts:{path:'/services/data/v60.0/query',kind:'buyer_account',sourceType:'Account',query:'SELECT Id, Name, AccountNumber, BillingCountry, Industry, Type FROM Account'},
    contacts:{path:'/services/data/v60.0/query',kind:'contact',sourceType:'Contact',query:'SELECT Id, Name, AccountId, Title, Email, Department FROM Contact'},
    opportunities:{path:'/services/data/v60.0/query',kind:'opportunity',sourceType:'Opportunity',query:'SELECT Id, Name, AccountId, StageName, Amount, CurrencyIsoCode, CloseDate FROM Opportunity'}
   }
  };
  const baseSpec=table[provider][domain];if(!baseSpec)return null;const spec={...baseSpec};
  if(provider==='oracle'){const version=String(providerConfig.apiVersion||'11.13.18.05');if(/^\d+(?:\.\d+){2,4}$/.test(version))spec.path=spec.path.replace('/11.13.18.05/',`/${version}/`);}
  if(provider==='salesforce'){const version=String(providerConfig.apiVersion||'60.0');if(/^\d{2,3}\.\d$/.test(version))spec.path=spec.path.replace('/v60.0/query','/v'+version+'/query');}
  return spec;
 }

 private async readCollection(provider:IntegrationProvider,spec:{path:string;kind:CanonicalProviderType;sourceType:string;query?:string},ctx:RequestContext,providerConfig:Record<string,unknown>={}):Promise<Record<string,unknown>[]>{
  const collected:Record<string,unknown>[]=[];let page=0;let next:string|null=null;let offset=0;
  while(true){
   if(++page>MAX_PAGES)throw Object.assign(new Error('Provider pagination exceeded the safety limit.'),{code:'PROVIDER_PAGE_LIMIT'});
   const url:URL=next?new URL(next,ctx.baseUrl):new URL(spec.path,ctx.baseUrl);
   if(url.origin!==ctx.baseUrl)throw Object.assign(new Error('Provider pagination link attempted to leave the configured tenant origin.'),{code:'PROVIDER_PAGINATION_ORIGIN_MISMATCH'});
   if(!next){
    if(provider==='salesforce'){url.searchParams.set('q',spec.query||'');}
    else if(provider==='dynamics'){if(typeof providerConfig.companyId==='string'&&providerConfig.companyId.trim()){const legalEntity=providerConfig.companyId.trim().replace(/'/g,"''");url.searchParams.set('$filter',"dataAreaId eq '"+legalEntity+"'");}url.searchParams.set('$top',String(PAGE_SIZE));}
    else if(provider==='sap'){url.searchParams.set('$format','json');url.searchParams.set('$top',String(PAGE_SIZE));url.searchParams.set('$skip',String(offset));}
    else if(provider==='oracle'){url.searchParams.set('limit',String(PAGE_SIZE));url.searchParams.set('offset',String(offset));}
   }
   if(provider==='sap'&&typeof providerConfig.sapClient==='string'&&/^\d{3}$/.test(providerConfig.sapClient))url.searchParams.set('sap-client',providerConfig.sapClient);
   const body=await this.requestJson(url,ctx);
   const pageBody=body as ProviderPage;
   const rows=objectRows(pageBody);
   collected.push(...rows.filter((row):row is Record<string,unknown>=>!!row&&typeof row==='object'&&!Array.isArray(row)));
   const link=nextLink(pageBody);
   if(link){next=new URL(link,url).toString();continue;}
   next=null;
   if(provider==='oracle'&&pageBody.hasMore){if(!rows.length)throw Object.assign(new Error('Oracle pagination reported more records but returned an empty page.'),{code:'PROVIDER_PAGINATION_STALLED'});offset+=rows.length;continue;}
   if((provider==='sap'||provider==='dynamics')&&rows.length===PAGE_SIZE){offset+=rows.length;continue;}
   break;
  }
  return collected;
 }
 private async requestJson(url:URL,ctx:RequestContext):Promise<ProviderPage>{
  for(let attempt=1;attempt<=4;attempt++){
   if(ctx.signal?.aborted)throw Object.assign(new Error('Provider sync timed out.'),{code:'JOB_TIMEOUT'});
   let response:Response;
   try{
    response=await fetch(url,{headers:{Authorization:`${ctx.token.token_type||'Bearer'} ${ctx.token.access_token}`,Accept:'application/json'},signal:ctx.signal?AbortSignal.any([ctx.signal,AbortSignal.timeout(25_000)]):AbortSignal.timeout(25_000),redirect:'error'});
   }catch(error){
    if(ctx.signal?.aborted)throw Object.assign(new Error('Provider sync timed out.'),{code:'JOB_TIMEOUT'});
    if(attempt===4){const timeoutError=error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError');throw Object.assign(new Error(timeoutError?'Provider API request timed out.':'Provider endpoint could not be reached.'),{code:timeoutError?'PROVIDER_TIMEOUT':'PROVIDER_UNAVAILABLE'});}
    await new Promise(resolve=>setTimeout(resolve,Math.min(1000*2**(attempt-1),8000)));continue;
   }
   if(response.ok)return await response.json() as ProviderPage;
   if(response.status===429||response.status===408||response.status>=500){
    if(attempt<4){const delay=response.status===429?parseRetryAfter(response.headers.get('retry-after')):Math.min(1000*2**(attempt-1),8000);await new Promise(resolve=>setTimeout(resolve,delay));continue;}
    const code=response.status===429?'PROVIDER_RATE_LIMIT':response.status===408?'PROVIDER_TIMEOUT':'PROVIDER_UNAVAILABLE';
    throw Object.assign(new Error(`Provider API returned HTTP ${response.status} after retrying.`),{code,status:response.status,retryAfter:parseRetryAfter(response.headers.get('retry-after'))});
   }
   const code=response.status===401||response.status===403?'PROVIDER_REAUTH_REQUIRED':response.status===404?'PROVIDER_ENDPOINT_NOT_FOUND':'PROVIDER_REQUEST_REJECTED';
   throw Object.assign(new Error(`Provider API rejected the request (HTTP ${response.status}). Check tenant configuration, API edition and granted scopes.`),{code,status:response.status});
  }
  throw Object.assign(new Error('Provider API request exhausted its retry budget.'),{code:'PROVIDER_UNAVAILABLE'});
 }

 private mapRecord(provider:IntegrationProvider,domain:string,raw:Record<string,unknown>,providerConfig:Record<string,unknown>={}):CanonicalProviderRecord|null{
  const endpoint=this.endpoint(provider,domain,providerConfig);if(!endpoint)return null;
  const idFields:Record<CanonicalProviderType,string[]>={
   material:['Id','id','ProductNumber','Product','ItemNumber','ItemId'],
   supplier:['Id','id','SupplierNumber','Supplier','VendorAccountNumber','VendorAccount'],
   purchase_order:['Id','id','PurchaseOrderNumber','OrderNumber','PurchId','PurchaseOrder'],
   production_batch:['Id','id','WorkOrderNumber','ProductionOrderNumber','ProductionOrder'],
   buyer_account:['Id','id','AccountNumber'],
   contact:['Id','id'],
   opportunity:['Id','id']
  };
  const name=text(first(raw,['Name','name','ProductName','ProductDescription','ItemDescription','Description','VendorName','SupplierName','PurchaseOrderNumber','OrderNumber','Subject','WorkOrderNumber','ProductionOrderNumber']));
  const id=text(first(raw,idFields[endpoint.kind]));
  if(!id)return null;
  const displayName=name||`${endpoint.kind.replaceAll('_',' ')} ${id}`;
  let attributes:Record<string,string|number|boolean|null>={};
  if(endpoint.kind==='material')attributes={sku:id,composition:text(first(raw,['Composition','composition','ProductComposition'])) ,baseUnit:text(first(raw,['BaseUnit','baseUnit','PrimaryUOMCode','PrimaryUnitOfMeasure','InventoryUnit'])) ,plant:text(first(raw,['Plant','InventoryOrganizationCode','OrganizationCode','SiteId']))};
  if(endpoint.kind==='supplier')attributes={supplierCode:id,country:text(first(raw,['Country','CountryName','CountryRegionId','TaxOrganizationCountry'])) ,city:text(first(raw,['City','CityName'])) ,qualification:text(first(raw,['SupplierStatus','Status','BusinessPartnerCategory']))};
  if(endpoint.kind==='purchase_order')attributes={orderNumber:id,supplierCode:text(first(raw,['Supplier','SupplierNumber','VendorAccount','OrderAccount','SupplierId'])) ,quantity:numeric(first(raw,['OrderQuantity','OrderedQuantity','Quantity','TotalQuantity'])) ,unit:text(first(raw,['PurchaseUnit','UnitOfMeasure','UOM','Unit'])) ,currency:text(first(raw,['DocumentCurrency','CurrencyCode','Currency','CurrencyIsoCode'])) ,deliveryDate:text(first(raw,['DeliveryDate','PromisedDeliveryDate','RequestedDeliveryDate','ExpectedDeliveryDate']))};
  if(endpoint.kind==='production_batch')attributes={productionOrder:id,materialSku:text(first(raw,['ProductNumber','ItemNumber','ItemId','Product'])) ,quantity:numeric(first(raw,['PlannedQuantity','ScheduledQuantity','OrderQuantity','Quantity'])) ,plant:text(first(raw,['Plant','OrganizationCode','SiteId'])) ,batch:text(first(raw,['BatchNumber','LotNumber','ProductionBatchId']))};
  if(endpoint.kind==='buyer_account')attributes={accountNumber:text(first(raw,['AccountNumber'])) ,country:text(first(raw,['BillingCountry'])) ,industry:text(first(raw,['Industry'])) ,customerType:text(first(raw,['Type']))};
  if(endpoint.kind==='contact')attributes={accountId:text(first(raw,['AccountId'])) ,jobTitle:text(first(raw,['Title'])) ,email:text(first(raw,['Email'])) ,department:text(first(raw,['Department']))};
  if(endpoint.kind==='opportunity')attributes={accountId:text(first(raw,['AccountId'])) ,stage:text(first(raw,['StageName'])) ,amount:numeric(first(raw,['Amount'])) ,currency:text(first(raw,['CurrencyIsoCode'])) ,closeDate:text(first(raw,['CloseDate']))};
  return {sourceId:id,recordType:endpoint.kind,sourceRecordType:endpoint.sourceType,displayName,attributes};
 }
}
