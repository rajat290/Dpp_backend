import { BadRequestException, Body, Controller, Get, Param, Post, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PoolClient } from 'pg';
import { CurrentUser } from './auth/current-user.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { notFound } from './common/http';

const MAX_FILE_SIZE = 20 * 1024 * 1024;

function detectContent(buffer: Buffer): { mime: string; extension: string } | null {
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return { mime: 'application/pdf', extension: '.pdf' };
  if (buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mime: 'image/png', extension: '.png' };
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', extension: '.jpg' };
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', extension: '.webp' };
  return null;
}

async function persistVersion(client: PoolClient, user: AppPrincipal, workspaceId: string, documentId: string, file: Express.Multer.File, displayName: string) {
  if (!file?.buffer || file.size < 1 || file.size > MAX_FILE_SIZE) throw new BadRequestException({ code: 'FILE_REJECTED', message: 'The file must be between 1 byte and 20 MB.' });
  const detected = detectContent(file.buffer);
  if (!detected) throw new BadRequestException({ code: 'FILE_REJECTED', message: 'Only PDF, PNG, JPEG, and WebP files are accepted.' });
  const document = await client.query(`SELECT id FROM documents WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL FOR UPDATE`, [documentId,workspaceId]);
  if (!document.rows[0]) return notFound();
  const next = await client.query<{ version: number }>('SELECT COALESCE(MAX(version_number),0)+1 AS version FROM document_versions WHERE workspace_id=$1 AND document_id=$2', [workspaceId,documentId]);
  const objectId = randomUUID();
  const objectKey = `${workspaceId}/${documentId}/${objectId}`;
  const root = process.env.PRIVATE_FILE_ROOT || resolve(process.cwd(), '.private-assets', 'files');
  const targetDirectory = join(root,workspaceId,documentId);
  await mkdir(targetDirectory,{recursive:true});
  const targetPath = join(targetDirectory,objectId);
  await writeFile(targetPath,file.buffer,{flag:'wx',mode:0o600});
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  try {
    const result = await client.query(`INSERT INTO document_versions(workspace_id,document_id,version_number,object_key,checksum_sha256,media_type,byte_size,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,version_number AS "versionNumber",media_type AS "mediaType",byte_size AS "byteSize",checksum_sha256 AS "checksumSha256",created_at AS "createdAt"`, [workspaceId,documentId,next.rows[0].version,objectKey,checksum,detected.mime,file.size,user.id]);
    await client.query(`UPDATE documents SET name=$3,status='received',review_status='not_reviewed',accepted_for_purpose=NULL,review_notes=NULL,reviewed_by=NULL,reviewed_at=NULL,uploaded_by=$4,updated_at=now() WHERE id=$1 AND workspace_id=$2`, [documentId,workspaceId,displayName,user.id]);
    await client.query(`INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata) VALUES ($1,$2,'document.file.uploaded','document',$3,$4::jsonb)`, [workspaceId,user.id,documentId,JSON.stringify({version: result.rows[0].versionNumber,mediaType:detected.mime,byteSize:file.size})]);
    return result.rows[0];
  } catch (error) {
    await unlink(targetPath).catch(() => undefined);
    throw error;
  }
}

@Controller('workspaces/:workspaceId')
export class FilesController {
  constructor(private readonly db: DatabaseService) {}

  @Post('documents/:documentId/versions')
  @UseInterceptors(FileInterceptor('file',{storage:memoryStorage(),limits:{fileSize:MAX_FILE_SIZE,files:1}}))
  async uploadDocumentVersion(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('documentId') documentId: string, @UploadedFile() file: Express.Multer.File, @Body() body: Record<string,string>) {
    const displayName = typeof body?.name === 'string' && body.name.trim().length >= 2 ? body.name.trim().slice(0,240) : file?.originalname?.slice(0,240);
    if (!displayName) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Document name is required.' });
    return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],(client) => persistVersion(client,user,workspaceId,documentId,file,displayName));
  }

  @Post('supplier/requests/:requestId/documents')
  @UseInterceptors(FileInterceptor('file',{storage:memoryStorage(),limits:{fileSize:MAX_FILE_SIZE,files:1}}))
  async uploadRequestEvidence(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('requestId') requestId: string, @UploadedFile() file: Express.Multer.File, @Body() body: Record<string,string>) {
    const name = typeof body?.name === 'string' && body.name.trim().length >= 2 ? body.name.trim().slice(0,240) : file?.originalname?.slice(0,240);
    const documentType = typeof body?.documentType === 'string' ? body.documentType.trim().slice(0,120) : '';
    if (!name || documentType.length < 2) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Document name and type are required.' });
    return this.db.withSupplierWorkspace(user,workspaceId,async (client) => {
      const request = await client.query(`SELECT r.id,r.supplier_relationship_id,r.requested_document_types FROM data_requests r JOIN supplier_memberships sm ON sm.workspace_id=r.workspace_id AND sm.supplier_relationship_id=r.supplier_relationship_id WHERE r.id=$1 AND r.workspace_id=$2 AND sm.user_id=$3 AND sm.status='active' AND r.status IN ('sent','in_progress','needs_clarification')`, [requestId,workspaceId,user.id]);
      const row = request.rows[0];
      if (!row || !(row.requested_document_types as string[]).some((item) => item.toLowerCase() === documentType.toLowerCase())) return notFound();
      const document = await client.query(`INSERT INTO documents(workspace_id,name,document_type,status,uploaded_by,visibility) VALUES ($1,$2,$3,'received',$4,'workspace') RETURNING id`, [workspaceId,name,documentType,user.id]);
      const documentId = document.rows[0].id as string;
      await client.query(`INSERT INTO document_links(workspace_id,document_id,data_request_id,purpose) VALUES ($1,$2,$3,'supplier request response')`, [workspaceId,documentId,requestId]);
      const version = await persistVersion(client,user,workspaceId,documentId,file,name);
      return { documentId, version };
    });
  }

  @Get('documents/:documentId/download')
  async downloadDocument(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('documentId') documentId: string, @Res() response: Response) {
    const version = await this.db.withWorkspace(user,workspaceId,'read',async (client,role) => {
      const result = await client.query(`SELECT dv.object_key,dv.media_type,dv.byte_size,d.name,d.visibility FROM document_versions dv JOIN documents d ON d.id=dv.document_id AND d.workspace_id=dv.workspace_id WHERE dv.workspace_id=$1 AND dv.document_id=$2 AND d.archived_at IS NULL ORDER BY dv.version_number DESC LIMIT 1`, [workspaceId,documentId]);
      if(result.rows[0]?.visibility==='internal'&&role!=='operations_admin')return undefined;
      return result.rows[0] as { object_key:string;media_type:string;byte_size:number;name:string } | undefined;
    });
    if (!version) return notFound();
    const parts = version.object_key.split('/');
    if (parts.length !== 3 || parts[0] !== workspaceId || parts[1] !== documentId || !/^[0-9a-f-]{36}$/i.test(parts[2])) return notFound();
    const root = process.env.PRIVATE_FILE_ROOT || resolve(process.cwd(),'.private-assets','files');
    const targetPath = resolve(root,workspaceId,documentId,parts[2]);
    if (!targetPath.startsWith(resolve(root)+ (process.platform === 'win32' ? '\\' : '/'))) return notFound();
    const contents = await readFile(targetPath);
    response.setHeader('Content-Type',version.media_type);
    response.setHeader('Content-Length',String(contents.byteLength));
    response.setHeader('Content-Disposition',`attachment; filename="${version.name.replace(/[\r\n"\\]/g,'_')}"`);
    response.setHeader('X-Content-Type-Options','nosniff');
    response.send(contents);
  }
}
