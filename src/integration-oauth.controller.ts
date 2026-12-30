import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Body, ConflictException, Controller, Get, Param, Post, Query, Redirect, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { CurrentUser } from './auth/current-user.decorator';
import { Public } from './auth/public.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { notFound } from './common/http';
import { validateProviderBaseUrl } from './integration-provider-adapters.service';

type Provider='sap'|'oracle'|'dynamics'|'salesforce';
type OAuthConfig={authorizeUrl:string;tokenUrl:string;clientId:string;clientSecret:string;scopes:string[];redirectUri:string};
type StatePayload={workspaceId:string;connectionId:string;userId:string;nonce:string;expiresAt:number};
const providers:Provider[]=['sap','oracle','dynamics','salesforce'];
const envName=(provider:Provider,key:string)=>`INTEGRATION_${provider.toUpperCase()}_${key}`;

function required(name:string){const value=process.env[name]?.trim();if(!value)throw new ServiceUnavailableException({code:'OAUTH_NOT_CONFIGURED',message:`Provider authorization is not configured (${name}).`});return value;}
function encryptionKey(){const raw=required('INTEGRATION_TOKEN_ENCRYPTION_KEY');const key=Buffer.from(raw,'base64');if(key.length!==32)throw new ServiceUnavailableException('INTEGRATION_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');return key;}
function seal(value:string){const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',encryptionKey(),iv);const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.');}
function unseal(value:string){const [iv,tag,data]=value.split('.');if(!iv||!tag||!data)throw new ServiceUnavailableException('Stored provider credential could not be decrypted.');const decipher=createDecipheriv('aes-256-gcm',encryptionKey(),Buffer.from(iv,'base64url'));decipher.setAuthTag(Buffer.from(tag,'base64url'));return Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8');}
function stateKey(){const key=required('INTEGRATION_STATE_SIGNING_KEY');if(Buffer.byteLength(key)<32)throw new ServiceUnavailableException('INTEGRATION_STATE_SIGNING_KEY must contain at least 32 characters.');return key;}
function signState(payload:StatePayload){const body=Buffer.from(JSON.stringify(payload)).toString('base64url');const signature=createHmac('sha256',stateKey()).update(body).digest('base64url');return body+'.'+signature;}
function readState(value:string):StatePayload{const [body,signature]=value.split('.');if(!body||!signature)throw new BadRequestException('Invalid OAuth state.');const expected=createHmac('sha256',stateKey()).update(body).digest();const actual=Buffer.from(signature,'base64url');if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new BadRequestException('Invalid OAuth state signature.');let payload:StatePayload;try{payload=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));}catch{throw new BadRequestException('Invalid OAuth state payload.');}if(!payload.workspaceId||!payload.connectionId||!payload.userId||!payload.nonce||payload.expiresAt<Date.now())throw new BadRequestException('OAuth state has expired or is incomplete.');return payload;}
function principal(id:string):AppPrincipal{return {id,issuer:'integration-oauth',subject:id,email:'integration-oauth@internal.invalid',displayName:null,platformRole:'user'};}
function oauthConfig(provider:Provider,environment:string,providerConfig:Record<string,unknown>={}):OAuthConfig{
 const clientId=required(envName(provider,'CLIENT_ID'));const clientSecret=required(envName(provider,'CLIENT_SECRET'));const redirectUri=required('INTEGRATION_OAUTH_REDIRECT_URI');
 let authorizeUrl=process.env[envName(provider,'AUTHORIZE_URL')]?.trim();let tokenUrl=process.env[envName(provider,'TOKEN_URL')]?.trim();
 if(provider==='dynamics'){
  const tenant=String(providerConfig.tenantId||process.env.INTEGRATION_DYNAMICS_TENANT_ID||'').trim();if(!tenant)throw new ServiceUnavailableException('Set the customer Microsoft Entra tenant ID in this connection before authorizing.');
  authorizeUrl=authorizeUrl||`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`;
  tokenUrl=tokenUrl||`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
 }
 if(provider==='salesforce'){
  const host=environment==='sandbox'?'https://test.salesforce.com':'https://login.salesforce.com';
  authorizeUrl=authorizeUrl||host+'/services/oauth2/authorize';tokenUrl=tokenUrl||host+'/services/oauth2/token';
 }
 if(!authorizeUrl||!tokenUrl)throw new ServiceUnavailableException({code:'OAUTH_ENDPOINTS_NOT_CONFIGURED',message:`Authorization and token endpoints must be configured for ${provider}.`});
 for(const endpoint of [authorizeUrl,tokenUrl])if(new URL(endpoint).protocol!=='https:')throw new ServiceUnavailableException('OAuth endpoints must use HTTPS.');
 const scopes=(process.env[envName(provider,'SCOPES')]||'').split(/[ ,]+/).filter(Boolean);
 if(!scopes.length)throw new ServiceUnavailableException({code:'OAUTH_SCOPES_NOT_CONFIGURED',message:`Configure ${envName(provider,'SCOPES')} for the least-privilege API scopes required.`});
 return {authorizeUrl,tokenUrl,clientId,clientSecret,scopes,redirectUri};
}

@Controller()
export class IntegrationOAuthController{
 constructor(private readonly db:DatabaseService){}

 @Post('workspaces/:workspaceId/integrations/:connectionId/authorize')
 async authorize(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string){
  return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
   const result=await client.query('SELECT id,provider,environment,status,provider_config FROM integration_connections WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL',[connectionId,workspaceId]);
   const connection=result.rows[0];if(!connection)return notFound();
   const provider=connection.provider as Provider;if(!providers.includes(provider))throw new BadRequestException('Unsupported provider.');
   const config=oauthConfig(provider,connection.environment,(connection.provider_config||{}) as Record<string,unknown>);
   const verifier=randomBytes(48).toString('base64url');const challenge=createHash('sha256').update(verifier).digest('base64url');
   const expiresAt=Date.now()+10*60_000;const state=signState({workspaceId,connectionId,userId:user.id,nonce:randomBytes(24).toString('base64url'),expiresAt});
   await client.query('DELETE FROM integration_oauth_states WHERE expires_at<now() OR (workspace_id=$1 AND connection_id=$2)',[workspaceId,connectionId]);
   await client.query(`INSERT INTO integration_oauth_states(state_hash,workspace_id,connection_id,initiated_by,code_verifier_ciphertext,expires_at)
    VALUES ($1,$2,$3,$4,$5,to_timestamp($6/1000.0))`,[createHash('sha256').update(state).digest('hex'),workspaceId,connectionId,user.id,seal(verifier),expiresAt]);
   await client.query(`UPDATE integration_connections SET status='authorization_pending',authorization_method='oauth2',last_error_code=NULL,last_error_message=NULL,updated_at=now() WHERE id=$1 AND workspace_id=$2`,[connectionId,workspaceId]);
   const url=new URL(config.authorizeUrl);url.searchParams.set('client_id',config.clientId);url.searchParams.set('redirect_uri',config.redirectUri);url.searchParams.set('response_type','code');url.searchParams.set('scope',config.scopes.join(' '));url.searchParams.set('state',state);url.searchParams.set('code_challenge',challenge);url.searchParams.set('code_challenge_method','S256');
   if(provider==='dynamics')url.searchParams.set('response_mode','query');
   await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata) VALUES ($1,$2,'integration.oauth.started','integration_connection',$3,$4::jsonb)`,[workspaceId,user.id,connectionId,JSON.stringify({provider})]);
   return {authorizationUrl:url.toString(),expiresAt:new Date(expiresAt).toISOString()};
  });
 }

 @Get('integrations/oauth/callback')
 @Public()
 @Redirect()
 async callback(@Query('code') code:string,@Query('state') state:string,@Query('error') oauthError?:string){
  if(oauthError)throw new BadRequestException({code:'PROVIDER_AUTHORIZATION_DENIED',message:'The provider declined or cancelled authorization.'});
  if(!code||!state)throw new BadRequestException('The provider callback is missing its authorization code or state.');
  const payload=readState(state);const user=principal(payload.userId);const appBase=required('APP_BASE_URL');
  // OAuth callbacks are public and carry workspace identity only in signed state,
  // so enforce the Integrations entitlement explicitly before storing credentials.
  await this.db.assertWorkspaceModule(user,payload.workspaceId,'integrations');
  await this.db.withWorkspace(user,payload.workspaceId,['client_admin','operations_admin'],async(client)=>{
   const stateHash=createHash('sha256').update(state).digest('hex');
   const pending=await client.query(`SELECT code_verifier_ciphertext FROM integration_oauth_states WHERE state_hash=$1 AND workspace_id=$2 AND connection_id=$3 AND initiated_by=$4 AND consumed_at IS NULL AND expires_at>now() FOR UPDATE`,[stateHash,payload.workspaceId,payload.connectionId,payload.userId]);
   if(!pending.rows[0])throw new BadRequestException('OAuth state was already used or has expired.');
   await client.query('UPDATE integration_oauth_states SET consumed_at=now() WHERE state_hash=$1',[stateHash]);
   const connectionResult=await client.query('SELECT provider,environment,provider_config FROM integration_connections WHERE id=$1 AND workspace_id=$2 AND disabled_at IS NULL',[payload.connectionId,payload.workspaceId]);
   const connection=connectionResult.rows[0];if(!connection)return notFound();
   const provider=connection.provider as Provider;const config=oauthConfig(provider,connection.environment,(connection.provider_config||{}) as Record<string,unknown>);
   const form=new URLSearchParams({grant_type:'authorization_code',code,client_id:config.clientId,client_secret:config.clientSecret,redirect_uri:config.redirectUri,code_verifier:unseal(pending.rows[0].code_verifier_ciphertext)});
   const response=await fetch(config.tokenUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:form,signal:AbortSignal.timeout(15000)});
   const tokenBody=(await response.json().catch(()=>({}))) as Record<string,unknown>;
   if(!response.ok||typeof tokenBody.access_token!=='string')throw new ConflictException({code:'OAUTH_TOKEN_EXCHANGE_FAILED',message:'The provider did not issue an access token. Check its OAuth app configuration and redirect URI.'});
   const expiresIn=Number(tokenBody.expires_in);const expiry=Number.isFinite(expiresIn)&&expiresIn>0?new Date(Date.now()+expiresIn*1000):null;
   const safeTokens={access_token:tokenBody.access_token,refresh_token:typeof tokenBody.refresh_token==='string'?tokenBody.refresh_token:null,token_type:typeof tokenBody.token_type==='string'?tokenBody.token_type:'Bearer',instance_url:typeof tokenBody.instance_url==='string'?tokenBody.instance_url:null,id:typeof tokenBody.id==='string'?tokenBody.id:null};
   await client.query(`INSERT INTO integration_credentials(connection_id,workspace_id,token_payload_ciphertext,token_expires_at,granted_scopes)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT(connection_id) DO UPDATE SET token_payload_ciphertext=EXCLUDED.token_payload_ciphertext,token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,updated_at=now()`,[payload.connectionId,payload.workspaceId,seal(JSON.stringify(safeTokens)),expiry,typeof tokenBody.scope==='string'?tokenBody.scope.split(/[ ,]+/).filter(Boolean):config.scopes]);
   await client.query(`UPDATE integration_connections SET status='authorization_pending',external_account_id=NULL,last_error_code=NULL,last_error_message='Authorization succeeded; provider health check is required.',updated_at=now() WHERE id=$1 AND workspace_id=$2`,[payload.connectionId,payload.workspaceId]);
   await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata) VALUES ($1,$2,'integration.oauth.completed','integration_connection',$3,$4::jsonb)`,[payload.workspaceId,payload.userId,payload.connectionId,JSON.stringify({provider})]);
  });
  return {url:new URL('/workspace/integrations?oauth=authorized',appBase).toString(),statusCode:302};
 }

 @Post('workspaces/:workspaceId/integrations/:connectionId/verify')
 async verify(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('connectionId') connectionId:string){
  return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
   const result=await client.query(`SELECT c.provider,c.environment,c.instance_url,c.provider_config,cr.token_payload_ciphertext FROM integration_connections c JOIN integration_credentials cr ON cr.connection_id=c.id AND cr.workspace_id=c.workspace_id WHERE c.id=$1 AND c.workspace_id=$2 AND c.disabled_at IS NULL FOR UPDATE OF c`,[connectionId,workspaceId]);
   const row=result.rows[0];if(!row)return notFound();
   const provider=row.provider as Provider;const token=JSON.parse(unseal(row.token_payload_ciphertext));const config=(row.provider_config||{}) as Record<string,unknown>;
   const baseUrl=typeof row.instance_url==='string'&&row.instance_url?row.instance_url:typeof token.instance_url==='string'?token.instance_url:null;
   let healthUrl=process.env[envName(provider,'HEALTHCHECK_URL')]?.trim()||null;
   if(!healthUrl&&baseUrl){const base=new URL(baseUrl);const version=String(config.apiVersion||'60.0');const apiVersion=/^\d{2,3}\.\d$/.test(version)?version:'60.0';const path=provider==='salesforce'?`/services/data/v${apiVersion}/limits`:provider==='dynamics'?(base.hostname.includes('operations.dynamics.com')?'/data/ReleasedProductsV2?$top=1':'/api/data/v9.2/WhoAmI'):provider==='sap'?'/sap/opu/odata/sap/API_PRODUCT_SRV/$metadata':'/fscmRestApi/resources/11.13.18.05/items?limit=1';const parsedHealth=new URL(path,base.origin);if(provider==='sap'&&typeof config.sapClient==='string'&&/^\d{3}$/.test(config.sapClient))parsedHealth.searchParams.set('sap-client',config.sapClient);healthUrl=parsedHealth.toString();}
   if(!healthUrl)throw new ServiceUnavailableException({code:'HEALTHCHECK_NOT_CONFIGURED',message:'Set this customer connection instance URL before verifying the provider API.'});
   const parsed=new URL(healthUrl);if(parsed.protocol!=='https:'||baseUrl&&parsed.origin!==new URL(baseUrl).origin)throw new BadRequestException('Provider health-check URL must use HTTPS on the configured customer instance.');
   if(baseUrl)await validateProviderBaseUrl(baseUrl);
   const response=await fetch(parsed.toString(),{headers:{Authorization:`${token.token_type||'Bearer'} ${token.access_token}`,Accept:'application/json'},signal:AbortSignal.timeout(12000),redirect:'error'});
   if(!response.ok){await client.query(`UPDATE integration_connections SET status='error',last_health_check_at=now(),last_error_code='HEALTH_CHECK_FAILED',last_error_message='Provider health check returned an unsuccessful response.',updated_at=now() WHERE id=$1 AND workspace_id=$2`,[connectionId,workspaceId]);return {status:'error',message:'Authorization is stored, but the provider health check failed. Review API permissions and the configured health endpoint.'};}
   await client.query(`UPDATE integration_connections SET status='connected',last_health_check_at=now(),last_error_code=NULL,last_error_message=NULL,updated_at=now() WHERE id=$1 AND workspace_id=$2`,[connectionId,workspaceId]);
   await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id) VALUES ($1,$2,'integration.connection.verified','integration_connection',$3)`,[workspaceId,user.id,connectionId]);
   return {status:'connected',verifiedAt:new Date().toISOString(),message:'Provider authorization and health check succeeded.'};
  });
 }
}
