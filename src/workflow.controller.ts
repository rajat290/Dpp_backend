import { BadRequestException, Body, Controller, Get, Param, Post, Res, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import type { Response } from 'express';
import QRCode from 'qrcode';
import { PoolClient } from 'pg';
import { CurrentUser } from './auth/current-user.decorator';
import { Public } from './auth/public.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { notFound, parseBody } from './common/http';
import {
  identifierCreateSchema, passportCreateSchema, passportSnapshotSchema, requestCreateSchema,
  requestReviewSchema, submissionSchema, supplierInviteAcceptSchema,
  supplierInviteSchema, supplierProfilePatchSchema, traceabilityCreateSchema, membershipInviteAcceptSchema, membershipInviteSchema,
} from './common/schemas';

const adminRoles = ['client_admin', 'operations_admin'] as const;
async function audit(client: PoolClient, user: AppPrincipal, action: string, type: string, id: string, metadata: Record<string, unknown> = {}) {
  await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata) VALUES (current_setting('app.workspace_id')::uuid,$1,$2,$3,$4,$5::jsonb)`, [user.id, action, type, id, JSON.stringify(metadata)]);
}
function tokenHash(token: string) { return createHash('sha256').update(token, 'utf8').digest(); }
function opaqueToken() { return randomBytes(32).toString('base64url'); }

@Controller()
export class WorkflowController {
  constructor(private readonly db: DatabaseService) {}

  @Get('supplier/workspaces')
  async supplierWorkspaces(@CurrentUser() user: AppPrincipal) {
    return this.db.withUser(user, async (client) => {
      const memberships = await client.query(`SELECT workspace_id AS "workspaceId",supplier_relationship_id AS "supplierRelationshipId" FROM supplier_memberships WHERE user_id=$1 AND status='active'`, [user.id]);
      const items = [];
      for (const membership of memberships.rows) {
        await client.query("SELECT set_config('app.workspace_id',$1,true)", [membership.workspaceId]);
        const detail = await client.query(`SELECT sr.display_name AS "supplierName",w.status AS "workspaceStatus",o.display_name AS "customerName" FROM supplier_relationships sr JOIN workspaces w ON w.id=sr.workspace_id JOIN organizations o ON o.id=w.organization_id WHERE sr.id=$1 AND sr.workspace_id=$2 AND w.archived_at IS NULL`, [membership.supplierRelationshipId,membership.workspaceId]);
        if (detail.rows[0]) items.push({ ...membership, ...detail.rows[0] });
      }
      await client.query("SELECT set_config('app.workspace_id','',true)");
      return { items };
    });
  }

  @Post('workspaces/:workspaceId/invitations')
  async inviteClientUser(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(membershipInviteSchema, body);
    return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
      const token=opaqueToken();
      const invitation=await client.query(`INSERT INTO workspace_invitations(workspace_id,email,role,token_hash,invited_by,expires_at) VALUES ($1,$2,$3,$4,$5,now()+interval '7 days') RETURNING id,expires_at AS "expiresAt"`,[workspaceId,input.email.toLowerCase(),input.role,tokenHash(token),user.id]);
      await audit(client,user,'workspace.invitation.created','workspace_invitation',invitation.rows[0].id,{role:input.role});
      return {invitationId:invitation.rows[0].id,expiresAt:invitation.rows[0].expiresAt,invitationToken:token,delivery:'manual',warning:'Share this token through an approved channel. It is returned once and is not emailed by this API.'};
    });
  }

  @Post('invitations/accept')
  async acceptClientInvite(@CurrentUser() user:AppPrincipal,@Body() body:unknown){
    const input=parseBody(membershipInviteAcceptSchema,body);
    return this.db.transaction(user.id,input.workspaceId,async(client)=>{
      const invitation=await client.query(`SELECT id,role,email,invited_by FROM workspace_invitations WHERE workspace_id=$1 AND token_hash=$2 AND status='pending' AND expires_at>now() FOR UPDATE`,[input.workspaceId,tokenHash(input.invitationToken)]);
      const row=invitation.rows[0];
      if(!row||row.email.toLowerCase()!==user.email.toLowerCase())return notFound();
      await client.query(`INSERT INTO workspace_memberships(workspace_id,user_id,role,status,invited_by,joined_at) VALUES ($1,$2,$3,'active',$4,now()) ON CONFLICT (workspace_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active',joined_at=now(),updated_at=now()`,[input.workspaceId,user.id,row.role,row.invited_by]);
      await client.query(`UPDATE workspace_invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1`,[row.id,user.id]);
      await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata) VALUES ($1,$2,'workspace.invitation.accepted','workspace_invitation',$3,$4::jsonb)`,[input.workspaceId,user.id,row.id,JSON.stringify({role:row.role})]);
      return {status:'accepted',role:row.role,workspaceId:input.workspaceId};
    });
  }

  @Post('workspaces/:workspaceId/suppliers/:supplierId/invitations')
  async inviteSupplier(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') supplierId: string, @Body() body: unknown) {
    const input = parseBody(supplierInviteSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const supplier = await client.query('SELECT id FROM supplier_relationships WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL', [supplierId, workspaceId]);
      if (!supplier.rows[0]) return notFound();
      const token = opaqueToken();
      const result = await client.query(`INSERT INTO supplier_invitations(workspace_id,supplier_relationship_id,email,token_hash,invited_by,expires_at) VALUES ($1,$2,$3,$4,$5,now()+interval '7 days') RETURNING id,expires_at AS "expiresAt"`, [workspaceId, supplierId, input.email.toLowerCase(), tokenHash(token), user.id]);
      await client.query(`UPDATE supplier_relationships SET status='invited',updated_at=now() WHERE id=$1 AND workspace_id=$2`, [supplierId, workspaceId]);
      await audit(client, user, 'supplier.invitation.created', 'supplier_invitation', result.rows[0].id);
      return { invitationId: result.rows[0].id, expiresAt: result.rows[0].expiresAt, invitationToken: token, delivery: 'manual', warning: 'Share this token through an approved channel. It is returned once and is not emailed by this API.' };
    });
  }

  @Post('supplier-invitations/accept')
  async acceptSupplierInvitation(@CurrentUser() user: AppPrincipal, @Body() body: unknown) {
    const input = parseBody(supplierInviteAcceptSchema, body);
    return this.db.transaction(user.id, input.workspaceId, async (client) => {
      const invitation = await client.query(`SELECT id,supplier_relationship_id,email FROM supplier_invitations WHERE workspace_id=$1 AND token_hash=$2 AND status='pending' AND expires_at>now() FOR UPDATE`, [input.workspaceId, tokenHash(input.invitationToken)]);
      const row = invitation.rows[0];
      if (!row || row.email.toLowerCase() !== user.email.toLowerCase()) return notFound();
      await client.query(`INSERT INTO supplier_memberships(workspace_id,supplier_relationship_id,user_id,status) VALUES ($1,$2,$3,'active') ON CONFLICT (workspace_id,supplier_relationship_id,user_id) DO UPDATE SET status='active',updated_at=now()`, [input.workspaceId, row.supplier_relationship_id, user.id]);
      await client.query(`UPDATE supplier_invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1`, [row.id, user.id]);
      await client.query(`UPDATE supplier_relationships SET status='in_progress',updated_at=now() WHERE id=$1 AND workspace_id=$2`, [row.supplier_relationship_id, input.workspaceId]);
      await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id) VALUES ($1,$2,'supplier.invitation.accepted','supplier_invitation',$3)`, [input.workspaceId, user.id, row.id]);
      return { status: 'accepted', supplierRelationshipId: row.supplier_relationship_id };
    });
  }

  @Get('workspaces/:workspaceId/supplier/relationships/:supplierId/profile')
  async getSupplierProfile(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') supplierId: string) {
    return this.db.withSupplierWorkspace(user, workspaceId, async (client) => {
      const result = await client.query(`SELECT sr.id,sr.display_name AS "displayName",sr.supplier_type AS "supplierType",sr.category,sr.contact_name AS "contactName",sr.business_email AS "businessEmail",sr.phone,sr.address,sr.manufacturing_capabilities AS "manufacturingCapabilities",sr.status FROM supplier_relationships sr JOIN supplier_memberships sm ON sm.supplier_relationship_id=sr.id AND sm.workspace_id=sr.workspace_id WHERE sr.id=$1 AND sr.workspace_id=$2 AND sm.user_id=$3 AND sm.status='active'`, [supplierId,workspaceId,user.id]);
      if (!result.rows[0]) return notFound();
      return result.rows[0];
    });
  }

  @Post('workspaces/:workspaceId/supplier/relationships/:supplierId/profile')
  async updateSupplierProfile(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') supplierId: string, @Body() body: unknown) {
    const input = parseBody(supplierProfilePatchSchema, body);
    return this.db.withSupplierWorkspace(user, workspaceId, async (client) => {
      const columns: Record<string,string> = { displayName:'display_name',supplierType:'supplier_type',category:'category',contactName:'contact_name',businessEmail:'business_email',phone:'phone',address:'address',manufacturingCapabilities:'manufacturing_capabilities' };
      const entries = Object.entries(input).filter(([key,value]) => value !== undefined && key in columns);
      const args: unknown[] = [supplierId,workspaceId,user.id];
      const sets = entries.map(([key,value]) => { args.push(key === 'address' ? JSON.stringify(value) : value); return `${columns[key]}=$${args.length}${key === 'address' ? '::jsonb' : ''}`; });
      const result = await client.query(`UPDATE supplier_relationships sr SET ${sets.join(',')},updated_at=now() WHERE sr.id=$1 AND sr.workspace_id=$2 AND EXISTS(SELECT 1 FROM supplier_memberships sm WHERE sm.supplier_relationship_id=sr.id AND sm.workspace_id=sr.workspace_id AND sm.user_id=$3 AND sm.status='active') RETURNING sr.id,sr.display_name AS "displayName",sr.supplier_type AS "supplierType",sr.category,sr.contact_name AS "contactName",sr.business_email AS "businessEmail",sr.phone,sr.address,sr.manufacturing_capabilities AS "manufacturingCapabilities",sr.status`, args);
      if (!result.rows[0]) return notFound();
      await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id) VALUES ($1,$2,'supplier.profile.updated','supplier_relationship',$3)`, [workspaceId,user.id,supplierId]);
      return result.rows[0];
    });
  }

  @Get('workspaces/:workspaceId/suppliers/:supplierId/invitations')
  async listSupplierInvitations(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') supplierId: string) {
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const supplier = await client.query('SELECT id FROM supplier_relationships WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL', [supplierId,workspaceId]);
      if (!supplier.rows[0]) return notFound();
      const result = await client.query(`SELECT id,email,CASE WHEN status='pending' AND expires_at<=now() THEN 'expired' ELSE status::text END AS status,expires_at AS "expiresAt",accepted_at AS "acceptedAt",created_at AS "createdAt" FROM supplier_invitations WHERE workspace_id=$1 AND supplier_relationship_id=$2 ORDER BY created_at DESC`, [workspaceId,supplierId]);
      return { items: result.rows };
    });
  }

  @Post('workspaces/:workspaceId/suppliers/:supplierId/invitations/:invitationId/revoke')
  async revokeSupplierInvitation(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') supplierId: string, @Param('invitationId') invitationId: string) {
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const result = await client.query(`UPDATE supplier_invitations SET status='revoked',revoked_at=now() WHERE id=$1 AND workspace_id=$2 AND supplier_relationship_id=$3 AND status='pending' AND expires_at>now() RETURNING id,status`, [invitationId,workspaceId,supplierId]);
      if (!result.rows[0]) return notFound();
      await audit(client,user,'supplier.invitation.revoked','supplier_invitation',invitationId);
      return result.rows[0];
    });
  }

  @Get('workspaces/:workspaceId/supplier/requests')
  async supplierRequests(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withSupplierWorkspace(user, workspaceId, async (client) => {
      const result = await client.query(`SELECT r.id,r.title,r.instructions,r.requested_fields AS "requestedFields",r.requested_document_types AS "requestedDocumentTypes",r.deadline,r.status,sr.display_name AS "supplierName",r.created_at AS "createdAt",(SELECT COALESCE(json_agg(json_build_object('id',d.id,'name',d.name,'documentType',d.document_type)),'[]'::json) FROM documents d JOIN document_links dl ON dl.document_id=d.id AND dl.workspace_id=d.workspace_id WHERE dl.workspace_id=r.workspace_id AND dl.data_request_id=r.id) AS "uploadedDocuments" FROM data_requests r JOIN supplier_relationships sr ON sr.id=r.supplier_relationship_id AND sr.workspace_id=r.workspace_id JOIN supplier_memberships sm ON sm.supplier_relationship_id=r.supplier_relationship_id AND sm.workspace_id=r.workspace_id WHERE r.workspace_id=$1 AND sm.user_id=$2 AND sm.status='active' AND r.status IN ('sent','in_progress','needs_clarification','submitted','under_review','accepted','closed') ORDER BY r.deadline NULLS LAST,r.created_at DESC`, [workspaceId, user.id]);
      return { items: result.rows };
    });
  }

  @Get('workspaces/:workspaceId/supplier/requests/:requestId')
  async getSupplierRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') id: string) {
    return this.db.withSupplierWorkspace(user, workspaceId, async (client) => {
      const result = await client.query(`SELECT r.id,r.title,r.instructions,r.requested_fields AS "requestedFields",r.requested_document_types AS "requestedDocumentTypes",r.deadline,r.status,r.supplier_relationship_id AS "supplierRelationshipId",(SELECT COALESCE(json_agg(json_build_object('id',d.id,'name',d.name,'documentType',d.document_type)),'[]'::json) FROM documents d JOIN document_links dl ON dl.document_id=d.id AND dl.workspace_id=d.workspace_id WHERE dl.workspace_id=r.workspace_id AND dl.data_request_id=r.id) AS "uploadedDocuments" FROM data_requests r JOIN supplier_memberships sm ON sm.workspace_id=r.workspace_id AND sm.supplier_relationship_id=r.supplier_relationship_id WHERE r.id=$1 AND r.workspace_id=$2 AND sm.user_id=$3 AND sm.status='active' AND r.status NOT IN ('draft','cancelled')`, [id, workspaceId, user.id]);
      if (!result.rows[0]) return notFound();
      const submissions = await client.query(`SELECT id,version_number AS "versionNumber",answers,status,submitted_at AS "submittedAt",reviewed_at AS "reviewedAt" FROM request_submissions WHERE data_request_id=$1 AND workspace_id=$2 ORDER BY version_number DESC`, [id, workspaceId]);
      const reviews = await client.query(`SELECT decision,notes,created_at AS "createdAt" FROM request_reviews WHERE data_request_id=$1 AND workspace_id=$2 ORDER BY created_at DESC`, [id,workspaceId]);
      return { ...result.rows[0], submissions: submissions.rows, reviews: reviews.rows };
    });
  }

  @Post('workspaces/:workspaceId/supplier/requests/:requestId/submissions')
  async submitRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') id: string, @Body() body: unknown) {
    const input = parseBody(submissionSchema, body);
    return this.db.withSupplierWorkspace(user, workspaceId, async (client) => {
      const request = await client.query(`SELECT r.id,r.status,r.requested_fields,r.requested_document_types FROM data_requests r JOIN supplier_memberships sm ON sm.workspace_id=r.workspace_id AND sm.supplier_relationship_id=r.supplier_relationship_id WHERE r.id=$1 AND r.workspace_id=$2 AND sm.user_id=$3 AND sm.status='active' FOR UPDATE OF r`, [id, workspaceId, user.id]);
      const row = request.rows[0];
      if (!row || !['sent','in_progress','needs_clarification'].includes(row.status)) return notFound();
      const missing = (row.requested_fields as string[]).filter((field) => input.answers[field] === undefined || input.answers[field] === null || input.answers[field] === '');
      if (missing.length) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Complete the required request fields.', fields: Object.fromEntries(missing.map((field) => [field, 'Required'])) });
      const requiredDocuments=row.requested_document_types as string[];
      if(requiredDocuments.length){
        const received=await client.query<{document_type:string}>(`SELECT d.document_type FROM documents d JOIN document_links dl ON dl.document_id=d.id AND dl.workspace_id=d.workspace_id WHERE dl.workspace_id=$1 AND dl.data_request_id=$2`,[workspaceId,id]);
        const have=new Set(received.rows.map((item)=>item.document_type.toLowerCase()));
        const missingDocuments=requiredDocuments.filter((type)=>!have.has(type.toLowerCase()));
        if(missingDocuments.length)throw new BadRequestException({code:'VALIDATION_ERROR',message:'Upload the requested evidence before submitting.',fields:Object.fromEntries(missingDocuments.map((type)=>[`document:${type}`,'Required']))});
      }
      const version = await client.query<{ next: number }>('SELECT COALESCE(MAX(version_number),0)+1 AS next FROM request_submissions WHERE workspace_id=$1 AND data_request_id=$2', [workspaceId, id]);
      const result = await client.query(`INSERT INTO request_submissions(workspace_id,data_request_id,version_number,submitted_by,answers,status) VALUES ($1,$2,$3,$4,$5::jsonb,'submitted') RETURNING id,version_number AS "versionNumber",status,submitted_at AS "submittedAt"`, [workspaceId, id, version.rows[0].next, user.id, JSON.stringify(input.answers)]);
      await client.query(`UPDATE data_requests SET status='submitted',updated_at=now() WHERE id=$1 AND workspace_id=$2`, [id, workspaceId]);
      await audit(client, user, 'data_request.submitted', 'data_request', id, { submissionId: result.rows[0].id, version: result.rows[0].versionNumber });
      return result.rows[0];
    });
  }

  @Get('workspaces/:workspaceId/requests')
  async listRequests(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT r.id,r.title,r.deadline,r.status,r.created_at AS "createdAt",s.display_name AS "supplierName",r.supplier_relationship_id AS "supplierRelationshipId" FROM data_requests r JOIN supplier_relationships s ON s.id=r.supplier_relationship_id AND s.workspace_id=r.workspace_id WHERE r.workspace_id=$1 ORDER BY r.created_at DESC`, [workspaceId]);
      return { items: result.rows };
    });
  }

  @Post('workspaces/:workspaceId/requests')
  async createRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(requestCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const result = await client.query(`INSERT INTO data_requests(workspace_id,supplier_relationship_id,title,instructions,requested_fields,requested_document_types,deadline,created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8) RETURNING *`, [workspaceId,input.supplierRelationshipId,input.title,input.instructions ?? null,JSON.stringify(input.requestedFields),JSON.stringify(input.requestedDocumentTypes),input.deadline ?? null,user.id]);
      await audit(client, user, 'data_request.created', 'data_request', result.rows[0].id);
      return result.rows[0];
    });
  }

  @Get('workspaces/:workspaceId/requests/:requestId')
  async getCustomerRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') id: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const request = await client.query(`SELECT r.id,r.title,r.instructions,r.requested_fields AS "requestedFields",r.requested_document_types AS "requestedDocumentTypes",r.deadline,r.status,r.supplier_relationship_id AS "supplierRelationshipId",s.display_name AS "supplierName",r.created_at AS "createdAt" FROM data_requests r JOIN supplier_relationships s ON s.id=r.supplier_relationship_id AND s.workspace_id=r.workspace_id WHERE r.id=$1 AND r.workspace_id=$2`, [id, workspaceId]);
      if (!request.rows[0]) return notFound();
      const submissions = await client.query(`SELECT rs.id,rs.version_number AS "versionNumber",rs.answers,rs.status,rs.submitted_at AS "submittedAt",rs.reviewed_at AS "reviewedAt",u.display_name AS "submittedBy" FROM request_submissions rs LEFT JOIN app_users u ON u.id=rs.submitted_by WHERE rs.workspace_id=$1 AND rs.data_request_id=$2 ORDER BY rs.version_number DESC`, [workspaceId, id]);
      const reviews = await client.query(`SELECT id,decision,notes,created_at AS "createdAt" FROM request_reviews WHERE workspace_id=$1 AND data_request_id=$2 ORDER BY created_at DESC`, [workspaceId, id]);
      const evidence = await client.query(`SELECT d.id,d.name,d.document_type AS "documentType",d.status,d.review_status AS "reviewStatus",d.created_at AS "createdAt" FROM documents d JOIN document_links dl ON dl.document_id=d.id AND dl.workspace_id=d.workspace_id WHERE dl.workspace_id=$1 AND dl.data_request_id=$2 ORDER BY d.created_at DESC`, [workspaceId, id]);
      return { ...request.rows[0], submissions: submissions.rows, reviews: reviews.rows, evidence: evidence.rows };
    });
  }

  @Post('workspaces/:workspaceId/requests/:requestId/send')
  async sendRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') id: string) {
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const recipient=await client.query(`SELECT 1 FROM data_requests r JOIN supplier_memberships sm ON sm.workspace_id=r.workspace_id AND sm.supplier_relationship_id=r.supplier_relationship_id WHERE r.id=$1 AND r.workspace_id=$2 AND sm.status='active' LIMIT 1`,[id,workspaceId]);
      if(!recipient.rows[0])throw new BadRequestException({code:'VALIDATION_ERROR',message:'Invite at least one supplier user before sending this portal request.'});
      const result = await client.query(`UPDATE data_requests SET status='sent',updated_at=now() WHERE id=$1 AND workspace_id=$2 AND status='draft' RETURNING id,status`, [id, workspaceId]);
      if (!result.rows[0]) return notFound();
      await audit(client, user, 'data_request.sent_to_portal', 'data_request', id, { emailDelivery: 'not_configured' });
      return { ...result.rows[0], emailDelivery: 'not_configured', message: 'The request is available in the invited supplier portal. Email reminders require a configured mail provider.' };
    });
  }

  @Post('workspaces/:workspaceId/requests/:requestId/review')
  async reviewRequest(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') id: string, @Body() body: unknown) {
    const input = parseBody(requestReviewSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const result = await client.query(`UPDATE data_requests SET status=$3,updated_at=now() WHERE id=$1 AND workspace_id=$2 AND status IN ('submitted','under_review','needs_clarification') RETURNING id,status`, [id, workspaceId, input.decision]);
      if (!result.rows[0]) return notFound();
      const review = await client.query(`INSERT INTO request_reviews(workspace_id,data_request_id,reviewer_id,decision,notes) VALUES ($1,$2,$3,$4,$5) RETURNING id,decision,created_at AS "createdAt"`, [workspaceId,id,user.id,input.decision,input.notes ?? null]);
      await audit(client, user, 'data_request.reviewed', 'data_request', id, { decision: input.decision, reviewId: review.rows[0].id });
      return { request: result.rows[0], review: review.rows[0] };
    });
  }

  @Post('workspaces/:workspaceId/traceability-links')
  async createTraceability(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(traceabilityCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      if (input.status === 'evidence_supported' && !input.evidenceDocumentId) {
        throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Evidence-supported relationships require an evidence document.' });
      }
      if(input.status==='evidence_supported'){
        const evidence=await client.query(`SELECT id FROM documents WHERE id=$1 AND workspace_id=$2 AND status='accepted' AND review_status='reviewed' AND (expires_on IS NULL OR expires_on>=CURRENT_DATE)`,[input.evidenceDocumentId,workspaceId]);
        if(!evidence.rows[0])throw new BadRequestException({code:'VALIDATION_ERROR',message:'Evidence must be accepted for its stated purpose before supporting a traceability relationship.'});
      }
      const result = await client.query(`INSERT INTO traceability_links(workspace_id,product_id,material_id,supplier_relationship_id,product_component_id,production_stage,relationship_type,facility_name,facility_location,source,status,confidence,effective_from,effective_to,created_by,reviewed_by,reviewed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::traceability_status,$12,$13,$14,$15::uuid,CASE WHEN $11::traceability_status IN ('reviewed','evidence_supported') THEN $15::uuid ELSE NULL::uuid END,CASE WHEN $11::traceability_status IN ('reviewed','evidence_supported') THEN now() ELSE NULL END) RETURNING *`, [workspaceId,input.productId ?? null,input.materialId ?? null,input.supplierRelationshipId ?? null,input.productComponentId ?? null,input.productionStage ?? null,input.relationshipType,input.facilityName ?? null,JSON.stringify(input.facilityLocation ?? {}),input.source ?? 'customer-provided',input.status,input.confidence ?? null,input.effectiveFrom ?? null,input.effectiveTo ?? null,user.id]);
      const link = result.rows[0];
      if (input.evidenceDocumentId) await client.query('INSERT INTO traceability_evidence(workspace_id,traceability_link_id,document_id) VALUES ($1,$2,$3)', [workspaceId,link.id,input.evidenceDocumentId]);
      await audit(client, user, 'traceability.created', 'traceability_link', link.id);
      return link;
    });
  }

  @Get('workspaces/:workspaceId/traceability-links')
  async listTraceability(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT tl.*,p.name AS product_name,m.name AS material_name,s.display_name AS supplier_name,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('documentId',d.id,'name',d.name,'documentType',d.document_type,'status',d.status,'reviewStatus',d.review_status)) FROM traceability_evidence te JOIN documents d ON d.id=te.document_id AND d.workspace_id=te.workspace_id WHERE te.workspace_id=tl.workspace_id AND te.traceability_link_id=tl.id AND d.archived_at IS NULL),'[]'::jsonb) AS evidence
        FROM traceability_links tl LEFT JOIN products p ON p.id=tl.product_id AND p.workspace_id=tl.workspace_id LEFT JOIN materials m ON m.id=tl.material_id AND m.workspace_id=tl.workspace_id LEFT JOIN supplier_relationships s ON s.id=tl.supplier_relationship_id AND s.workspace_id=tl.workspace_id WHERE tl.workspace_id=$1 ORDER BY tl.created_at DESC`, [workspaceId]);
      return { items: result.rows };
    });
  }

  @Post('workspaces/:workspaceId/passports')
  async createPassport(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(passportCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const product = await client.query(`SELECT id FROM products WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL`, [input.productId,workspaceId]);
      if (!product.rows[0]) return notFound();
      const result = await client.query(`INSERT INTO passports(workspace_id,product_id,status,schema_version,created_by) VALUES ($1,$2,'draft',$3,$4) RETURNING *`, [workspaceId,input.productId,input.schemaVersion,user.id]);
      await audit(client, user, 'passport.created', 'passport', result.rows[0].id);
      return result.rows[0];
    });
  }

  @Get('workspaces/:workspaceId/passports')
  async listPassports(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT ps.id,ps.product_id AS "productId",p.name AS "productName",ps.status,ps.schema_version AS "schemaVersion",ps.created_at AS "createdAt",ps.updated_at AS "updatedAt" FROM passports ps JOIN products p ON p.id=ps.product_id AND p.workspace_id=ps.workspace_id WHERE ps.workspace_id=$1 ORDER BY ps.updated_at DESC`, [workspaceId]);
      return { items: result.rows };
    });
  }

  @Get('workspaces/:workspaceId/passports/:passportId')
  async getPassport(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const passport = await client.query(`SELECT ps.id,ps.product_id AS "productId",p.name AS "productName",p.product_code AS "productCode",ps.status,ps.schema_version AS "schemaVersion",ps.created_at AS "createdAt",ps.updated_at AS "updatedAt" FROM passports ps JOIN products p ON p.id=ps.product_id AND p.workspace_id=ps.workspace_id WHERE ps.id=$1 AND ps.workspace_id=$2`, [passportId, workspaceId]);
      if (!passport.rows[0]) return notFound();
      const versions = await client.query(`SELECT id,version_number AS "versionNumber",public_snapshot AS "publicSnapshot",content_sha256 AS "contentSha256",approved_by AS "approvedBy",approved_at AS "approvedAt",published_at AS "publishedAt",unpublished_at AS "unpublishedAt",created_at AS "createdAt" FROM passport_versions WHERE passport_id=$1 AND workspace_id=$2 ORDER BY version_number DESC`, [passportId, workspaceId]);
      const identifiers = await client.query(`SELECT id,scope,batch_reference AS "batchReference",status,created_at AS "createdAt" FROM identifiers WHERE workspace_id=$1 AND passport_version_id IN (SELECT id FROM passport_versions WHERE passport_id=$2 AND workspace_id=$1) ORDER BY created_at DESC`, [workspaceId, passportId]);
      return { ...passport.rows[0], versions: versions.rows, identifiers: identifiers.rows };
    });
  }

  @Post('workspaces/:workspaceId/passports/:passportId/versions')
  async createPassportVersion(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string, @Body() body: unknown) {
    const input = parseBody(passportSnapshotSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const passport = await client.query(`SELECT ps.id,ps.product_id,ps.schema_version,p.name,p.product_code,p.category,p.description,p.specifications,p.manufacturing_company,p.manufacturing_location,p.updated_at FROM passports ps JOIN products p ON p.id=ps.product_id AND p.workspace_id=ps.workspace_id WHERE ps.id=$1 AND ps.workspace_id=$2 FOR UPDATE OF ps`, [passportId,workspaceId]);
      const product = passport.rows[0];
      if (!product) return notFound();
      const data: Record<string, unknown> = {};
      for (const field of input.fields) {
        if (field === 'product.name') data.productName = product.name;
        if (field === 'product.productCode') data.productCode = product.product_code;
        if (field === 'product.category') data.category = product.category;
        if (field === 'product.description') data.description = product.description;
        if (field === 'product.specifications') {
          const specs=product.specifications&&typeof product.specifications==='object'?product.specifications as Record<string,unknown>:{};
          const publicKeys=['fibreComposition','fabricType','fabricWeight','colour','sizeRange','manufacturingProcess','countryOfOrigin','careInformation'];
          data.specifications=Object.fromEntries(publicKeys.filter((key)=>specs[key]!==undefined).map((key)=>[key,specs[key]]));
        }
        if (field === 'product.manufacturingCompany') data.manufacturingCompany = product.manufacturing_company;
        if (field === 'product.manufacturingLocation') {
          const location=product.manufacturing_location&&typeof product.manufacturing_location==='object'?product.manufacturing_location as Record<string,unknown>:{};
          const publicKeys=['country','countryCode','region','city'];
          data.manufacturingLocation=Object.fromEntries(publicKeys.filter((key)=>location[key]!==undefined).map((key)=>[key,location[key]]));
        }
        if (field === 'materials') {
          const components = await client.query(`SELECT m.name,pc.component_name AS "componentName",pc.composition_percent AS "compositionPercent",pc.quantity,pc.quantity_unit AS "quantityUnit",m.composition,m.recycled_classification AS "recycledClassification",m.review_status AS "reviewStatus" FROM product_components pc JOIN materials m ON m.id=pc.material_id AND m.workspace_id=pc.workspace_id WHERE pc.product_id=$1 AND pc.workspace_id=$2 ORDER BY pc.created_at`, [product.product_id,workspaceId]);
          data.materials = components.rows.map((row: Record<string, unknown>) => ({
            name: row.name,
            componentName: row.componentName,
            compositionPercent: row.compositionPercent,
            quantity: row.quantity,
            quantityUnit: row.quantityUnit,
            recycledClassification: row.recycledClassification,
            informationStatus: row.reviewStatus,
          }));
        }
      }
      const snapshot = { schemaVersion: product.schema_version, lastUpdated: product.updated_at, selectedFields: input.fields, publicationNote: 'Fields selected for publication by the product owner. Information may be supplier-reported or customer-reviewed; no independent verification or compliance certification is implied.', data };
      const hash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      const current = await client.query<{ next: number }>('SELECT COALESCE(MAX(version_number),0)+1 AS next FROM passport_versions WHERE workspace_id=$1 AND passport_id=$2', [workspaceId,passportId]);
      const version = await client.query(`INSERT INTO passport_versions(workspace_id,passport_id,version_number,public_snapshot,content_sha256,created_by) VALUES ($1,$2,$3,$4::jsonb,$5,$6) RETURNING id,version_number AS "versionNumber",content_sha256 AS "contentSha256",created_at AS "createdAt"`, [workspaceId,passportId,current.rows[0].next,JSON.stringify(snapshot),hash,user.id]);
      await client.query(`UPDATE passports SET status='awaiting_approval',updated_at=now() WHERE id=$1 AND workspace_id=$2`, [passportId,workspaceId]);
      await audit(client, user, 'passport.version.created', 'passport', passportId, { version: version.rows[0].versionNumber, contentSha256: hash });
      return { ...version.rows[0], publicSnapshot: snapshot };
    });
  }

  @Post('workspaces/:workspaceId/passports/:passportId/versions/:versionId/approve')
  async approvePassport(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string, @Param('versionId') versionId: string) {
    return this.db.withWorkspace(user, workspaceId, ['client_admin'], async (client) => {
      const result = await client.query(`UPDATE passport_versions SET approved_by=$1,approved_at=now() WHERE id=$2 AND passport_id=$3 AND workspace_id=$4 AND approved_at IS NULL AND published_at IS NULL RETURNING id,version_number AS "versionNumber",approved_at AS "approvedAt"`, [user.id,versionId,passportId,workspaceId]);
      if (!result.rows[0]) return notFound();
      await audit(client, user, 'passport.approved', 'passport', passportId, { versionId });
      return result.rows[0];
    });
  }

  @Post('workspaces/:workspaceId/passports/:passportId/versions/:versionId/publish')
  async publishPassport(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string, @Param('versionId') versionId: string) {
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const latest = await client.query(`SELECT id FROM passport_versions WHERE passport_id=$1 AND workspace_id=$2 ORDER BY version_number DESC LIMIT 1`, [passportId, workspaceId]);
      if (latest.rows[0]?.id !== versionId) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Only the latest passport version can be published. Review and approve the latest draft first.' });
      await client.query(`UPDATE passport_versions SET unpublished_at=now() WHERE passport_id=$1 AND workspace_id=$2 AND id<>$3 AND published_at IS NOT NULL AND unpublished_at IS NULL`, [passportId,workspaceId,versionId]);
      const version = await client.query(`UPDATE passport_versions SET published_at=now() WHERE id=$1 AND passport_id=$2 AND workspace_id=$3 AND approved_at IS NOT NULL AND published_at IS NULL AND unpublished_at IS NULL RETURNING id,public_snapshot,version_number AS "versionNumber"`, [versionId,passportId,workspaceId]);
      if (!version.rows[0]) return notFound();
      await client.query(`UPDATE identifiers SET passport_version_id=$1 WHERE workspace_id=$2 AND status='active' AND passport_version_id IN (SELECT id FROM passport_versions WHERE passport_id=$3 AND workspace_id=$2)`, [versionId,workspaceId,passportId]);
      await client.query(`INSERT INTO public_passport_resolver(token,active,public_snapshot,published_at) SELECT i.token,true,$2::jsonb,now() FROM identifiers i WHERE i.workspace_id=$1 AND i.status='active' AND i.passport_version_id=$3 ON CONFLICT(token) DO UPDATE SET active=true,public_snapshot=EXCLUDED.public_snapshot,published_at=EXCLUDED.published_at,updated_at=now()`, [workspaceId,JSON.stringify(version.rows[0].public_snapshot),versionId]);
      await client.query(`UPDATE passports SET status='published',approved_by=$3,approved_at=COALESCE(approved_at,now()),updated_at=now() WHERE id=$1 AND workspace_id=$2`, [passportId,workspaceId,user.id]);
      await audit(client, user, 'passport.published', 'passport', passportId, { versionId, version: version.rows[0].versionNumber });
      return { passportId, versionId, versionNumber: version.rows[0].versionNumber, published: true };
    });
  }

  @Post('workspaces/:workspaceId/passports/:passportId/unpublish')
  async unpublishPassport(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string, @Body() body: unknown) {
    const versionId = (body as { versionId?: unknown })?.versionId;
    if (typeof versionId !== 'string') return notFound();
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const current = await client.query(`SELECT id FROM passport_versions WHERE passport_id=$1 AND workspace_id=$2 AND published_at IS NOT NULL AND unpublished_at IS NULL ORDER BY version_number DESC LIMIT 1`, [passportId,workspaceId]);
      if (current.rows[0]?.id !== versionId) return notFound();
      const version = await client.query(`UPDATE passport_versions SET unpublished_at=now() WHERE id=$1 AND passport_id=$2 AND workspace_id=$3 AND published_at IS NOT NULL AND unpublished_at IS NULL RETURNING id`, [versionId,passportId,workspaceId]);
      if (!version.rows[0]) return notFound();
      await client.query(`UPDATE passports SET status='unpublished',updated_at=now() WHERE id=$1 AND workspace_id=$2`, [passportId,workspaceId]);
      await client.query(`UPDATE public_passport_resolver SET active=false,updated_at=now() WHERE token IN (SELECT token FROM identifiers WHERE workspace_id=$1 AND passport_version_id IN (SELECT id FROM passport_versions WHERE passport_id=$2 AND workspace_id=$1))`, [workspaceId,passportId]);
      await audit(client, user, 'passport.unpublished', 'passport', passportId, { versionId });
      return { passportId, versionId, published: false };
    });
  }

  @Post('workspaces/:workspaceId/passports/:passportId/identifiers')
  async createIdentifier(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('passportId') passportId: string, @Body() body: unknown) {
    const input = parseBody(identifierCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...adminRoles], async (client) => {
      const current = await client.query(`SELECT id,public_snapshot FROM passport_versions WHERE passport_id=$1 AND workspace_id=$2 AND published_at IS NOT NULL AND unpublished_at IS NULL ORDER BY version_number DESC LIMIT 1`, [passportId,workspaceId]);
      if (!current.rows[0]) return notFound();
      const token = opaqueToken();
      const identifier = await client.query(`INSERT INTO identifiers(workspace_id,passport_version_id,token,scope,batch_reference,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,token,scope,batch_reference AS "batchReference",status,created_at AS "createdAt"`, [workspaceId,current.rows[0].id,token,input.scope,input.batchReference ?? null,user.id]);
      const configuredPublicBase = process.env.PUBLIC_PASSPORT_BASE_URL;
      if (process.env.NODE_ENV === 'production') {
        try {
          if (!configuredPublicBase || new URL(configuredPublicBase).protocol !== 'https:') throw new Error('invalid public passport URL');
        } catch {
          throw new ServiceUnavailableException('Production identifier issuance requires PUBLIC_PASSPORT_BASE_URL with an HTTPS origin.');
        }
      }
      const publicBase = (configuredPublicBase || 'http://localhost:3000/p').replace(/\/$/, '');
      const targetUrl = `${publicBase}/${token}`;
      const svg = await QRCode.toString(targetUrl, { type: 'svg', errorCorrectionLevel: 'Q', margin: 2 });
      const fileName = `${randomUUID()}.svg`;
      const storageRoot = process.env.PRIVATE_QR_ROOT || resolve(process.cwd(), '.private-assets', 'qr');
      const directory = join(storageRoot, workspaceId);
      await mkdir(directory, { recursive: true });
      const objectKey = `${workspaceId}/${fileName}`;
      await writeFile(join(directory, fileName), svg, { flag: 'wx', mode: 0o600 });
      await client.query(`INSERT INTO qr_assets(workspace_id,identifier_id,format,object_key) VALUES ($1,$2,'svg',$3)`, [workspaceId,identifier.rows[0].id,objectKey]);
      await client.query(`INSERT INTO public_passport_resolver(token,active,public_snapshot,published_at) VALUES ($1,true,$2::jsonb,now())`, [token,JSON.stringify(current.rows[0].public_snapshot)]);
      await audit(client, user, 'identifier.created', 'identifier', identifier.rows[0].id, { scope: input.scope });
      return { ...identifier.rows[0], qrDownloadPath: `/api/v1/workspaces/${workspaceId}/identifiers/${identifier.rows[0].id}/qr.svg`, targetUrl };
    });
  }

  @Get('workspaces/:workspaceId/identifiers')
  async listIdentifiers(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT i.id,i.token,i.scope,i.batch_reference AS "batchReference",i.status,i.created_at AS "createdAt",p.product_id AS "productId",pr.name AS "productName" FROM identifiers i JOIN passport_versions pv ON pv.id=i.passport_version_id AND pv.workspace_id=i.workspace_id JOIN passports p ON p.id=pv.passport_id AND p.workspace_id=pv.workspace_id JOIN products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE i.workspace_id=$1 ORDER BY i.created_at DESC`, [workspaceId]);
      return { items: result.rows };
    });
  }

  @Get('workspaces/:workspaceId/identifiers/:identifierId/qr.svg')
  async downloadQr(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('identifierId') id: string, @Res() response: Response) {
    const file = await this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT object_key FROM qr_assets WHERE workspace_id=$1 AND identifier_id=$2 AND format='svg' LIMIT 1`, [workspaceId,id]);
      return result.rows[0]?.object_key as string | undefined;
    });
    if (!file) return notFound();
    const [scopedWorkspace, fileName] = file.split('/');
    if (scopedWorkspace !== workspaceId || !fileName || fileName.includes('..')) return notFound();
    const root = process.env.PRIVATE_QR_ROOT || resolve(process.cwd(), '.private-assets', 'qr');
    const contents = await readFile(join(root,workspaceId,fileName));
    response.setHeader('Content-Type','image/svg+xml');
    response.setHeader('Content-Disposition',`attachment; filename="identifier-${id}.svg"`);
    response.send(contents);
  }

  @Get('public/passports/:token')
  @Public()
  async publicPassport(@Param('token') token: string) {
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) return notFound();
    const result = await this.db.transaction(null, null, async (client) => client.query(`SELECT public_snapshot AS "publicSnapshot" FROM public_passport_resolver WHERE token=$1 AND active=true`, [token]));
    if (!result.rows[0]) return notFound();
    return { passport: result.rows[0].publicSnapshot };
  }
}
