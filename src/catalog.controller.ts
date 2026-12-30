import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { PoolClient } from 'pg';
import { CurrentUser } from './auth/current-user.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { parseBody, safeDatabaseError, notFound } from './common/http';
import {
  componentCreateSchema, documentCreateSchema, documentReviewSchema, materialCreateSchema,
  componentSupplierSchema, materialPatchSchema, pageQuerySchema, productCreateSchema, productPatchSchema, documentMetadataPatchSchema,
  supplierCreateSchema, supplierPatchSchema,
} from './common/schemas';

async function addAudit(client: PoolClient, actor: string, action: string, type: string, id: string, metadata: Record<string, unknown> = {}) {
  await client.query('INSERT INTO audit_events(workspace_id, actor_user_id, action, target_type, target_id, metadata) VALUES (current_setting(\'app.workspace_id\')::uuid, $1, $2, $3, $4, $5::jsonb)', [actor, action, type, id, JSON.stringify(metadata)]);
}

const writeRoles = ['client_admin', 'operations_admin'] as const;
const editMaps = {
  supplier: { displayName: 'display_name', supplierType: 'supplier_type', category: 'category', contactName: 'contact_name', businessEmail: 'business_email', phone: 'phone', address: 'address', manufacturingCapabilities: 'manufacturing_capabilities', status: 'status', notes: 'notes' },
  product: { name: 'name', productCode: 'product_code', styleNumber: 'style_number', sku: 'sku', category: 'category', description: 'description', brandReference: 'brand_reference', manufacturingCompany: 'manufacturing_company', manufacturingLocation: 'manufacturing_location', specifications: 'specifications', status: 'status' },
  material: { name: 'name', materialType: 'material_type', category: 'category', composition: 'composition', origin: 'origin', recycledClassification: 'recycled_classification', dataSource: 'data_source', reviewStatus: 'review_status' },
} as const;

async function updateAllowlisted(client: PoolClient, table: string, id: string, workspaceId: string, values: Record<string, unknown>, columns: Record<string, string>, actor: string, type: string) {
  const entries = Object.entries(values).filter(([key, value]) => value !== undefined && key in columns);
  if (!entries.length) return notFound();
  const args: unknown[] = [id, workspaceId];
  const assignments = entries.map(([key, value]) => {
    args.push(value);
    return `${columns[key]}=$${args.length}`;
  });
  assignments.push('updated_at=now()');
  const result = await client.query(`UPDATE ${table} SET ${assignments.join(', ')} WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL RETURNING *`, args);
  if (!result.rows[0]) return notFound();
  await addAudit(client, actor, `${type}.updated`, type, id);
  return result.rows[0];
}

@Controller('workspaces/:workspaceId')
export class CatalogController {
  constructor(private readonly db: DatabaseService) {}

  @Get('overview')
  async overview(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const counts=await client.query(`SELECT
        (SELECT count(*) FROM products WHERE workspace_id=$1 AND archived_at IS NULL)::int AS products,
        (SELECT count(*) FROM supplier_relationships WHERE workspace_id=$1 AND archived_at IS NULL)::int AS suppliers,
        (SELECT count(*) FROM materials WHERE workspace_id=$1 AND archived_at IS NULL)::int AS materials,
        (SELECT count(*) FROM documents WHERE workspace_id=$1 AND archived_at IS NULL)::int AS documents,
        (SELECT count(*) FROM data_requests WHERE workspace_id=$1 AND status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification'))::int AS "openRequests",
        (SELECT count(*) FROM documents WHERE workspace_id=$1 AND archived_at IS NULL AND expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+30 AND status NOT IN ('expired','superseded','rejected'))::int AS "expiringDocuments",
        (SELECT count(*) FROM passports WHERE workspace_id=$1 AND status='published')::int AS "publishedPassports",
        (SELECT count(*) FROM passports WHERE workspace_id=$1 AND status IN ('draft','awaiting_approval'))::int AS "draftPassports",
        (SELECT count(*) FROM products p WHERE p.workspace_id=$1 AND p.archived_at IS NULL AND (NOT EXISTS(SELECT 1 FROM product_components pc WHERE pc.workspace_id=p.workspace_id AND pc.product_id=p.id) OR NOT EXISTS(SELECT 1 FROM traceability_links tl WHERE tl.workspace_id=p.workspace_id AND tl.product_id=p.id AND tl.status IN ('reviewed','evidence_supported'))))::int AS "traceabilityGaps"`,[workspaceId]);
      const activity=await client.query(`SELECT id,action,target_type AS "targetType",target_id AS "targetId",occurred_at AS "occurredAt" FROM audit_events WHERE workspace_id=$1 ORDER BY occurred_at DESC LIMIT 10`,[workspaceId]);
      return {metrics:counts.rows[0],definitions:{openRequests:'Requests not accepted, closed, or cancelled.',expiringDocuments:'Documents with an expiry date from today through 30 days ahead, excluding expired, superseded, and rejected records.',traceabilityGaps:'Active products missing a material component or a reviewed/evidence-supported product traceability link.'},recentActivity:activity.rows};
    });
  }

  @Get('reports/data-gaps')
  async dataGaps(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const products=await client.query(`SELECT p.id,p.name,p.product_code AS "productCode",array_remove(ARRAY[CASE WHEN p.product_code IS NULL THEN 'product code' END,CASE WHEN NOT EXISTS(SELECT 1 FROM product_components pc WHERE pc.workspace_id=p.workspace_id AND pc.product_id=p.id) THEN 'material composition' END,CASE WHEN NOT EXISTS(SELECT 1 FROM traceability_links tl WHERE tl.workspace_id=p.workspace_id AND tl.product_id=p.id AND tl.status IN ('reviewed','evidence_supported')) THEN 'reviewed traceability link' END],NULL) AS gaps FROM products p WHERE p.workspace_id=$1 AND p.archived_at IS NULL AND (p.product_code IS NULL OR NOT EXISTS(SELECT 1 FROM product_components pc WHERE pc.workspace_id=p.workspace_id AND pc.product_id=p.id) OR NOT EXISTS(SELECT 1 FROM traceability_links tl WHERE tl.workspace_id=p.workspace_id AND tl.product_id=p.id AND tl.status IN ('reviewed','evidence_supported'))) ORDER BY p.name`,[workspaceId]);
      const requests=await client.query(`SELECT r.id,r.title,s.display_name AS "supplierName",r.deadline,r.status FROM data_requests r JOIN supplier_relationships s ON s.id=r.supplier_relationship_id AND s.workspace_id=r.workspace_id WHERE r.workspace_id=$1 AND r.status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification') ORDER BY r.deadline NULLS LAST`,[workspaceId]);
      return {products:products.rows,pendingRequests:requests.rows,definitions:{productGaps:'Missing product code, material components, or a reviewed/evidence-supported traceability link.',pendingRequests:'Requests whose status is draft, sent, in progress, submitted, under review, or needs clarification.'}};
    });
  }

  @Get('reports/expiring-documents')
  async expiringDocuments(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string){
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const result=await client.query(`SELECT id,name,document_type AS "documentType",expires_on AS "expiresOn",status,review_status AS "reviewStatus" FROM documents WHERE workspace_id=$1 AND archived_at IS NULL AND expires_on<=CURRENT_DATE+90 AND expires_on IS NOT NULL AND status NOT IN ('superseded','rejected') ORDER BY expires_on`,[workspaceId]);
      return {items:result.rows,windowDays:90};
    });
  }

  @Get('reports/analytics')
  async reportsAnalytics(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Query('days') daysRaw?:string){
    const allowedDays=[30,90,180,365];
    const days=allowedDays.includes(Number(daysRaw))?Number(daysRaw):90;
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const [summary,products,suppliers,evidence,traceability,trends]=await Promise.all([
        client.query(`SELECT
          (SELECT count(*)::int FROM products WHERE workspace_id=$1 AND archived_at IS NULL) AS "totalProducts",
          (SELECT count(*)::int FROM products WHERE workspace_id=$1 AND archived_at IS NULL AND status='active') AS "activeProducts",
          (SELECT count(*)::int FROM supplier_relationships WHERE workspace_id=$1 AND archived_at IS NULL) AS "totalSuppliers",
          (SELECT count(*)::int FROM supplier_relationships WHERE workspace_id=$1 AND archived_at IS NULL AND status IN ('submitted','under_review','approved')) AS "contributingSuppliers",
          (SELECT count(*)::int FROM materials WHERE workspace_id=$1 AND archived_at IS NULL) AS "totalMaterials",
          (SELECT count(*)::int FROM documents WHERE workspace_id=$1 AND archived_at IS NULL) AS "totalDocuments",
          (SELECT count(*)::int FROM documents WHERE workspace_id=$1 AND archived_at IS NULL AND review_status IN ('reviewed','evidence_supported')) AS "reviewedDocuments",
          (SELECT count(*)::int FROM passports WHERE workspace_id=$1 AND status='published') AS "publishedPassports",
          (SELECT count(*)::int FROM passports WHERE workspace_id=$1 AND status IN ('draft','awaiting_approval')) AS "inProgressPassports",
          (SELECT count(*)::int FROM data_requests WHERE workspace_id=$1 AND status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification')) AS "openRequests",
          (SELECT count(*)::int FROM data_requests WHERE workspace_id=$1 AND deadline<CURRENT_DATE AND status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification')) AS "overdueRequests",
          (SELECT count(*)::int FROM traceability_links WHERE workspace_id=$1) AS "traceabilityLinks",
          (SELECT count(*)::int FROM traceability_links WHERE workspace_id=$1 AND status IN ('reviewed','evidence_supported')) AS "reviewedTraceabilityLinks",
          (SELECT count(*)::int FROM products p WHERE p.workspace_id=$1 AND p.archived_at IS NULL AND p.product_code IS NOT NULL
            AND EXISTS(SELECT 1 FROM product_components pc WHERE pc.workspace_id=p.workspace_id AND pc.product_id=p.id)
            AND EXISTS(SELECT 1 FROM traceability_links tl WHERE tl.workspace_id=p.workspace_id AND tl.product_id=p.id AND tl.status IN ('reviewed','evidence_supported'))) AS "productsWithReviewedCoverage"`,[workspaceId]),
        client.query(`SELECT p.id,p.name,p.product_code AS "productCode",p.status,
          count(DISTINCT pc.id)::int AS "materialComponents",
          count(DISTINCT pcs.supplier_relationship_id)::int AS "linkedSuppliers",
          count(DISTINCT tl.id)::int AS "traceabilityLinks",
          count(DISTINCT tl.id) FILTER (WHERE tl.status IN ('reviewed','evidence_supported'))::int AS "reviewedLinks",
          CASE WHEN p.product_code IS NOT NULL THEN true ELSE false END AS "hasProductCode",
          (p.product_code IS NOT NULL AND count(DISTINCT pc.id)>0 AND count(DISTINCT tl.id) FILTER (WHERE tl.status IN ('reviewed','evidence_supported'))>0) AS "hasMinimumReviewedCoverage"
          FROM products p
          LEFT JOIN product_components pc ON pc.workspace_id=p.workspace_id AND pc.product_id=p.id
          LEFT JOIN product_component_suppliers pcs ON pcs.workspace_id=pc.workspace_id AND pcs.product_component_id=pc.id
          LEFT JOIN traceability_links tl ON tl.workspace_id=p.workspace_id AND tl.product_id=p.id
          WHERE p.workspace_id=$1 AND p.archived_at IS NULL
          GROUP BY p.id ORDER BY "hasMinimumReviewedCoverage",p.name LIMIT 100`,[workspaceId]),
        client.query(`SELECT s.id,s.display_name AS "supplierName",s.status,
          count(DISTINCT r.id)::int AS "totalRequests",
          count(DISTINCT r.id) FILTER (WHERE r.status IN ('submitted','under_review','needs_clarification','accepted','closed'))::int AS "respondedRequests",
          count(DISTINCT r.id) FILTER (WHERE r.status='accepted')::int AS "acceptedRequests",
          count(DISTINCT r.id) FILTER (WHERE r.deadline<CURRENT_DATE AND r.status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification'))::int AS "overdueRequests",
          max(rs.submitted_at) AS "lastSubmissionAt"
          FROM supplier_relationships s
          LEFT JOIN data_requests r ON r.workspace_id=s.workspace_id AND r.supplier_relationship_id=s.id
          LEFT JOIN request_submissions rs ON rs.workspace_id=r.workspace_id AND rs.data_request_id=r.id
          WHERE s.workspace_id=$1 AND s.archived_at IS NULL
          GROUP BY s.id ORDER BY "totalRequests" DESC,s.display_name LIMIT 50`,[workspaceId]),
        client.query(`SELECT review_status AS status,count(*)::int AS count FROM documents WHERE workspace_id=$1 AND archived_at IS NULL GROUP BY review_status ORDER BY count DESC`,[workspaceId]),
        client.query(`SELECT status,count(*)::int AS count FROM traceability_links WHERE workspace_id=$1 GROUP BY status ORDER BY count DESC`,[workspaceId]),
        client.query(`WITH months AS (SELECT generate_series(date_trunc('month',now())-((CASE WHEN $2::int=30 THEN 1 WHEN $2::int=90 THEN 3 WHEN $2::int=180 THEN 5 ELSE 11 END)::text || ' months')::interval,date_trunc('month',now()),interval '1 month') AS month)
          SELECT to_char(months.month,'Mon YY') AS label,
            (SELECT count(*)::int FROM products p WHERE p.workspace_id=$1 AND date_trunc('month',p.created_at)=months.month AND p.archived_at IS NULL) AS products,
            (SELECT count(*)::int FROM request_submissions rs WHERE rs.workspace_id=$1 AND date_trunc('month',rs.submitted_at)=months.month) AS submissions,
            (SELECT count(*)::int FROM passport_versions pv WHERE pv.workspace_id=$1 AND pv.published_at IS NOT NULL AND date_trunc('month',pv.published_at)=months.month) AS publications
          FROM months ORDER BY months.month`,[workspaceId,days])
      ]);
      return {periodDays:days,generatedAt:new Date().toISOString(),summary:summary.rows[0],products:products.rows,suppliers:suppliers.rows,evidence:evidence.rows,traceability:traceability.rows,trends:trends.rows,
        definitions:{productsWithReviewedCoverage:'Products with a product code, at least one material component, and at least one reviewed or evidence-supported product traceability link. This is an operational completeness indicator, not a compliance assessment.',supplierResponse:'A request is counted as responded when its current status is submitted, under review, needs clarification, accepted, or closed.',reviewedDocuments:'Documents whose review status is reviewed or evidence-supported. This does not independently validate the issuer or the underlying claim.'}};
    });
  }

  @Get('suppliers')
  async listSuppliers(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    const page = parseBody(pageQuerySchema, query);
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT id, display_name AS "displayName", supplier_type AS "supplierType", category, contact_name AS "contactName", business_email AS "businessEmail", phone, status, created_at AS "createdAt", updated_at AS "updatedAt" FROM supplier_relationships WHERE workspace_id=$1 AND archived_at IS NULL AND ($4::text IS NULL OR display_name ILIKE '%' || $4 || '%' OR COALESCE(business_email,'') ILIKE '%' || $4 || '%' OR COALESCE(supplier_type,'') ILIKE '%' || $4 || '%') ORDER BY display_name LIMIT $2 OFFSET $3`, [workspaceId, page.limit, page.offset, page.search ?? null]);
      return { items: result.rows, nextCursor: result.rows.length === page.limit ? String(page.offset + page.limit) : null };
    });
  }

  @Post('suppliers')
  async createSupplier(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(supplierCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async (client) => {
      try {
        const identity = await client.query<{ id: string }>('INSERT INTO supplier_identities(legal_name, normalized_name, country_code) VALUES ($1, $2, $3) RETURNING id', [input.legalName, input.legalName.toLowerCase().replace(/\s+/g, ' '), input.countryCode?.toUpperCase() ?? null]);
        const supplier = await client.query(`INSERT INTO supplier_relationships(workspace_id, supplier_identity_id, display_name, supplier_type, category, contact_name, business_email, phone, address, manufacturing_capabilities, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11) RETURNING *`, [workspaceId, identity.rows[0].id, input.displayName, input.supplierType ?? null, input.category ?? null, input.contactName ?? null, input.businessEmail?.toLowerCase() ?? null, input.phone ?? null, JSON.stringify(input.address ?? {}), input.manufacturingCapabilities ?? null, user.id]);
        await addAudit(client, user.id, 'supplier.created', 'supplier', supplier.rows[0].id);
        return supplier.rows[0];
      } catch (error) { return safeDatabaseError(error); }
    });
  }

  @Get('suppliers/:supplierId')
  async getSupplier(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') id: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query('SELECT * FROM supplier_relationships WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL', [id, workspaceId]);
      return result.rows[0] ?? notFound();
    });
  }

  @Patch('suppliers/:supplierId')
  async updateSupplier(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('supplierId') id: string, @Body() body: unknown) {
    const input = parseBody(supplierPatchSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], (client) => updateAllowlisted(client, 'supplier_relationships', id, workspaceId, input, editMaps.supplier, user.id, 'supplier'));
  }

  @Get('products')
  async listProducts(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    const page = parseBody(pageQuerySchema, query);
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT id, name, product_code AS "productCode", style_number AS "styleNumber", sku, category, status, created_at AS "createdAt", updated_at AS "updatedAt" FROM products WHERE workspace_id=$1 AND archived_at IS NULL AND ($4::text IS NULL OR name ILIKE '%' || $4 || '%' OR COALESCE(product_code,'') ILIKE '%' || $4 || '%' OR COALESCE(sku,'') ILIKE '%' || $4 || '%' OR COALESCE(category,'') ILIKE '%' || $4 || '%') ORDER BY updated_at DESC LIMIT $2 OFFSET $3`, [workspaceId, page.limit, page.offset, page.search ?? null]);
      return { items: result.rows, nextCursor: result.rows.length === page.limit ? String(page.offset + page.limit) : null };
    });
  }

  @Post('products')
  async createProduct(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(productCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async (client) => {
      try {
        const result = await client.query(`INSERT INTO products(workspace_id,name,product_code,style_number,sku,category,description,brand_reference,manufacturing_company,manufacturing_location,specifications,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12) RETURNING *`, [workspaceId, input.name, input.productCode ?? null, input.styleNumber ?? null, input.sku ?? null, input.category ?? null, input.description ?? null, input.brandReference ?? null, input.manufacturingCompany ?? null, JSON.stringify(input.manufacturingLocation ?? {}), JSON.stringify(input.specifications ?? {}), user.id]);
        await addAudit(client, user.id, 'product.created', 'product', result.rows[0].id);
        return result.rows[0];
      } catch (error) { return safeDatabaseError(error); }
    });
  }

  @Get('products/:productId')
  async getProduct(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('productId') id: string) {
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const product = await client.query('SELECT * FROM products WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL', [id, workspaceId]);
      if (!product.rows[0]) return notFound();
      const components = await client.query(`SELECT pc.*, m.name AS material_name FROM product_components pc JOIN materials m ON m.id=pc.material_id AND m.workspace_id=pc.workspace_id WHERE pc.product_id=$1 AND pc.workspace_id=$2 ORDER BY pc.created_at`, [id, workspaceId]);
      return { ...product.rows[0], components: components.rows };
    });
  }

  @Patch('products/:productId')
  async updateProduct(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('productId') id: string, @Body() body: unknown) {
    const input = parseBody(productPatchSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async(client) => {
      if(input.status==='archived'){
        const result=await client.query(`UPDATE products SET status='archived',archived_at=now(),updated_at=now() WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL RETURNING *`,[id,workspaceId]);
        if(!result.rows[0])return notFound();
        await addAudit(client,user.id,'product.archived','product',id);
        return result.rows[0];
      }
      if(input.status==='active'){
        const result=await client.query(`UPDATE products SET status='active',archived_at=NULL,updated_at=now() WHERE id=$1 AND workspace_id=$2 RETURNING *`,[id,workspaceId]);
        if(!result.rows[0])return notFound();
        await addAudit(client,user.id,'product.restored','product',id);
        const {status: _status,...fields}=input;
        return Object.keys(fields).length?updateAllowlisted(client,'products',id,workspaceId,fields,editMaps.product,user.id,'product'):result.rows[0];
      }
      return updateAllowlisted(client, 'products', id, workspaceId, input, editMaps.product, user.id, 'product');
    });
  }

  @Post('products/:productId/components')
  async addComponent(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('productId') productId: string, @Body() body: unknown) {
    const input = parseBody(componentCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async (client) => {
      try {
        if(input.compositionDeclaredComplete){
          if(input.compositionPercent===undefined)throw new BadRequestException({code:'VALIDATION_ERROR',message:'A complete composition requires a percentage for every component.'});
          const existing=await client.query<{total:string;unknowns:number}>(`SELECT COALESCE(SUM(composition_percent),0)::text AS total,count(*) FILTER (WHERE composition_percent IS NULL)::int AS unknowns FROM product_components WHERE workspace_id=$1 AND product_id=$2`,[workspaceId,productId]);
          if(existing.rows[0].unknowns>0||Math.abs(Number(existing.rows[0].total)+input.compositionPercent-100)>0.01)throw new BadRequestException({code:'VALIDATION_ERROR',message:'A composition marked complete must total 100% and contain no missing component percentages.'});
        }
        const result = await client.query(`INSERT INTO product_components(workspace_id,product_id,material_id,component_name,composition_percent,quantity,quantity_unit,quantity_basis,composition_declared_complete) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [workspaceId, productId, input.materialId, input.componentName ?? null, input.compositionPercent ?? null, input.quantity ?? null, input.quantityUnit ?? null, input.quantityBasis ?? null, input.compositionDeclaredComplete]);
        await addAudit(client, user.id, 'product.component.created', 'product_component', result.rows[0].id);
        return result.rows[0];
      } catch (error) { return safeDatabaseError(error); }
    });
  }

  @Post('products/:productId/components/:componentId/suppliers')
  async addComponentSupplier(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('productId') productId:string,@Param('componentId') componentId:string,@Body() body:unknown){
    const input=parseBody(componentSupplierSchema,body);
    return this.db.withWorkspace(user,workspaceId,[...writeRoles],async(client)=>{
      const component=await client.query(`SELECT id FROM product_components WHERE id=$1 AND product_id=$2 AND workspace_id=$3`,[componentId,productId,workspaceId]);
      if(!component.rows[0])return notFound();
      const result=await client.query(`INSERT INTO product_component_suppliers(workspace_id,product_component_id,supplier_relationship_id,supplier_role) VALUES ($1,$2,$3,$4) RETURNING *`,[workspaceId,componentId,input.supplierRelationshipId,input.supplierRole]);
      await addAudit(client,user.id,'product.component.supplier.linked','product_component_supplier',componentId,{supplierRelationshipId:input.supplierRelationshipId});
      return result.rows[0];
    });
  }

  @Get('materials')
  async listMaterials(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    const page = parseBody(pageQuerySchema, query);
    return this.db.withWorkspace(user, workspaceId, 'read', async (client) => {
      const result = await client.query(`SELECT id,name,material_type AS "materialType",category,recycled_classification AS "recycledClassification",review_status AS "reviewStatus",updated_at AS "updatedAt" FROM materials WHERE workspace_id=$1 AND archived_at IS NULL AND ($4::text IS NULL OR name ILIKE '%' || $4 || '%' OR COALESCE(material_type,'') ILIKE '%' || $4 || '%' OR COALESCE(category,'') ILIKE '%' || $4 || '%') ORDER BY updated_at DESC LIMIT $2 OFFSET $3`, [workspaceId, page.limit, page.offset, page.search ?? null]);
      return { items: result.rows, nextCursor: result.rows.length === page.limit ? String(page.offset + page.limit) : null };
    });
  }

  @Post('materials')
  async createMaterial(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(materialCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async (client) => {
      const result = await client.query(`INSERT INTO materials(workspace_id,name,material_type,category,composition,origin,recycled_classification,data_source,created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9) RETURNING *`, [workspaceId, input.name, input.materialType ?? null, input.category ?? null, JSON.stringify(input.composition ?? {}), JSON.stringify(input.origin ?? {}), input.recycledClassification ?? null, input.dataSource ?? null, user.id]);
      await addAudit(client, user.id, 'material.created', 'material', result.rows[0].id);
      return result.rows[0];
    });
  }

  @Patch('materials/:materialId')
  async updateMaterial(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('materialId') id: string, @Body() body: unknown) {
    const input = parseBody(materialPatchSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async(client) => {
      if(input.reviewStatus==='evidence_supported'){
        const evidence=await client.query(`SELECT 1 FROM document_links dl JOIN documents d ON d.id=dl.document_id AND d.workspace_id=dl.workspace_id WHERE dl.workspace_id=$1 AND dl.material_id=$2 AND d.status='accepted' AND d.review_status='reviewed' LIMIT 1`,[workspaceId,id]);
        if(!evidence.rows[0])throw new BadRequestException({code:'VALIDATION_ERROR',message:'Material evidence must be accepted for its stated purpose before the record is marked evidence-supported.'});
      }
      return updateAllowlisted(client, 'materials', id, workspaceId, input, editMaps.material, user.id, 'material');
    });
  }

  @Get('documents')
  async listDocuments(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    const page = parseBody(pageQuerySchema, query);
    return this.db.withWorkspace(user, workspaceId, 'read', async (client, role) => {
      const result = await client.query(`
        SELECT d.id,d.name,d.document_type AS "documentType",d.issuer,
          d.reference_number AS "referenceNumber",d.issued_on AS "issuedOn",
          d.expires_on AS "expiresOn",d.status,d.review_status AS "reviewStatus",
          d.visibility,d.review_notes AS "reviewNotes",d.accepted_for_purpose AS "acceptedForPurpose",
          d.created_at AS "createdAt",d.updated_at AS "updatedAt",
          CASE WHEN d.expires_on IS NULL THEN 'no_expiry'
               WHEN d.expires_on < CURRENT_DATE THEN 'expired'
               WHEN d.expires_on <= CURRENT_DATE + 30 THEN 'expiring_soon'
               ELSE 'valid' END AS "expiryState",
          COALESCE(v.version_count,0)::int AS "versionCount",
          v.latest_version AS "latestVersion",
          COALESCE(l.links,'[]'::jsonb) AS links
        FROM documents d
        LEFT JOIN LATERAL (
          SELECT count(*) AS version_count,max(version_number) AS latest_version
          FROM document_versions dv WHERE dv.workspace_id=d.workspace_id AND dv.document_id=d.id
        ) v ON true
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
            'purpose',dl.purpose,'supplierRelationshipId',dl.supplier_relationship_id,
            'productId',dl.product_id,'materialId',dl.material_id,
            'productComponentId',dl.product_component_id,'dataRequestId',dl.data_request_id
          )) AS links FROM document_links dl WHERE dl.workspace_id=d.workspace_id AND dl.document_id=d.id
        ) l ON true
        WHERE d.workspace_id=$1 AND d.archived_at IS NULL
          AND (d.visibility<>'internal' OR $4='operations_admin')
          AND ($5='' OR d.name ILIKE '%'||$5||'%' OR d.document_type ILIKE '%'||$5||'%' OR COALESCE(d.issuer,'') ILIKE '%'||$5||'%' OR COALESCE(d.reference_number,'') ILIKE '%'||$5||'%')
        ORDER BY d.updated_at DESC LIMIT $2 OFFSET $3
      `, [workspaceId,page.limit,page.offset,role,page.search ?? '']);
      return { items: result.rows, nextCursor: result.rows.length === page.limit ? String(page.offset + page.limit) : null };
    });
  }

  @Post('documents')
  async createDocument(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    const input = parseBody(documentCreateSchema, body);
    return this.db.withWorkspace(user, workspaceId, [...writeRoles], async (client) => {
      const result = await client.query(`INSERT INTO documents(workspace_id,name,document_type,issuer,reference_number,issued_on,expires_on,status,uploaded_by,visibility) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9) RETURNING id,name,document_type AS "documentType",status,visibility`,
        [workspaceId,input.name,input.documentType,input.issuer ?? null,input.referenceNumber ?? null,input.issuedOn ?? null,input.expiresOn ?? null,user.id,input.visibility]);
      const documentId = result.rows[0].id;
      await client.query(`INSERT INTO document_links(workspace_id,document_id,supplier_relationship_id,product_id,material_id,product_component_id,purpose) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [workspaceId,documentId,input.supplierRelationshipId ?? null,input.productId ?? null,input.materialId ?? null,input.productComponentId ?? null,input.purpose ?? 'supporting evidence']);
      await addAudit(client,user.id,'document.metadata.created','document',documentId,{documentType:input.documentType});
      return result.rows[0];
    });
  }

  @Get('documents/:documentId')
  async getDocument(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Param('documentId') id: string) {
    return this.db.withWorkspace(user,workspaceId,'read',async(client,role)=>{
      const document=await client.query(`SELECT id,name,document_type AS "documentType",issuer,reference_number AS "referenceNumber",issued_on AS "issuedOn",expires_on AS "expiresOn",status,review_status AS "reviewStatus",visibility,review_notes AS "reviewNotes",accepted_for_purpose AS "acceptedForPurpose",created_at AS "createdAt",updated_at AS "updatedAt" FROM documents WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL AND (visibility<>'internal' OR $3='operations_admin')`,[id,workspaceId,role]);
      if(!document.rows[0])return notFound();
      // A pg PoolClient runs one query at a time; keep these reads sequential
      // rather than concurrently queueing queries on the same checked-out client.
      const versions=await client.query(`SELECT id,version_number AS "versionNumber",checksum_sha256 AS "checksumSha256",media_type AS "mediaType",byte_size AS "byteSize",created_at AS "createdAt",uploaded_by AS "uploadedBy" FROM document_versions WHERE workspace_id=$1 AND document_id=$2 ORDER BY version_number DESC`,[workspaceId,id]);
      const links=await client.query(`SELECT supplier_relationship_id AS "supplierRelationshipId",product_id AS "productId",material_id AS "materialId",product_component_id AS "productComponentId",data_request_id AS "dataRequestId",purpose FROM document_links WHERE workspace_id=$1 AND document_id=$2`,[workspaceId,id]);
      const reviews=await client.query(`SELECT id,decision AS status,purpose,notes,created_at AS "createdAt",reviewed_by AS "reviewedBy" FROM document_review_events WHERE workspace_id=$1 AND document_id=$2 ORDER BY created_at DESC`,[workspaceId,id]);
      return { ...document.rows[0], versions:versions.rows, links:links.rows, reviews:reviews.rows };
    });
  }

  @Patch('documents/:documentId')
  async updateDocument(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Param('documentId') id: string,@Body() body: unknown) {
    const input=parseBody(documentMetadataPatchSchema,body);
    return this.db.withWorkspace(user,workspaceId,[...writeRoles],async(client)=>{
      const columns:Record<string,string>={name:'name',documentType:'document_type',issuer:'issuer',referenceNumber:'reference_number',issuedOn:'issued_on',expiresOn:'expires_on',visibility:'visibility'};
      const args:unknown[]=[id,workspaceId];
      const sets=Object.entries(input).map(([key,value])=>{args.push(value);return `${columns[key]}=$${args.length}`;});
      sets.push('updated_at=now()');
      const updated=await client.query(`UPDATE documents SET ${sets.join(',')} WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL RETURNING id,name,document_type AS "documentType",issuer,reference_number AS "referenceNumber",issued_on AS "issuedOn",expires_on AS "expiresOn",visibility,status`,args);
      if(!updated.rows[0])return notFound();
      await addAudit(client,user.id,'document.metadata.updated','document',id,{fields:Object.keys(input)});
      return updated.rows[0];
    });
  }

  @Get('documents/:documentId/versions')
  async listDocumentVersions(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('documentId') id:string) {
    return this.db.withWorkspace(user,workspaceId,'read',async(client)=>{
      const exists=await client.query('SELECT id FROM documents WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL',[id,workspaceId]);
      if(!exists.rows[0])return notFound();
      const result=await client.query(`SELECT id,version_number AS "versionNumber",checksum_sha256 AS "checksumSha256",media_type AS "mediaType",byte_size AS "byteSize",created_at AS "createdAt" FROM document_versions WHERE workspace_id=$1 AND document_id=$2 ORDER BY version_number DESC`,[workspaceId,id]);
      return {items:result.rows};
    });
  }

  @Patch('documents/:documentId/review')
  async reviewDocument(@CurrentUser() user: AppPrincipal,@Param('workspaceId') workspaceId: string,@Param('documentId') id: string,@Body() body: unknown) {
    const input=parseBody(documentReviewSchema,body);
    return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
      if(input.status==='accepted'){
        const evidence=await client.query(`SELECT d.id,d.expires_on FROM documents d WHERE d.id=$1 AND d.workspace_id=$2 AND EXISTS(SELECT 1 FROM document_versions dv WHERE dv.document_id=d.id AND dv.workspace_id=d.workspace_id)`,[id,workspaceId]);
        if(!evidence.rows[0])throw new BadRequestException({code:'VALIDATION_ERROR',message:'A document needs an uploaded file before it can be accepted.'});
        if(evidence.rows[0].expires_on&&new Date(evidence.rows[0].expires_on)<new Date(new Date().toISOString().slice(0,10)))throw new BadRequestException({code:'VALIDATION_ERROR',message:'An expired document cannot be accepted as current evidence.'});
      }
      const result=await client.query(`UPDATE documents SET status=$3::document_status,review_status=CASE WHEN $3::document_status='accepted' THEN 'reviewed'::record_review_status WHEN $3::document_status='rejected' THEN 'rejected'::record_review_status ELSE review_status END,accepted_for_purpose=$4,review_notes=$5,reviewed_by=$6,reviewed_at=now(),updated_at=now() WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL RETURNING id,status,review_status AS "reviewStatus",review_notes AS "reviewNotes",accepted_for_purpose AS "acceptedForPurpose"`,[id,workspaceId,input.status,input.purpose ?? null,input.notes ?? null,user.id]);
      if(!result.rows[0])return notFound();
      await client.query(`INSERT INTO document_review_events(workspace_id,document_id,decision,purpose,notes,reviewed_by) VALUES ($1,$2,$3,$4,$5,$6)`,[workspaceId,id,input.status,input.purpose ?? null,input.notes ?? null,user.id]);
      await addAudit(client,user.id,'document.reviewed','document',id,{status:input.status});
      return result.rows[0];
    });
  }

  @Post('documents/:documentId/archive')
  async archiveDocument(@CurrentUser() user:AppPrincipal,@Param('workspaceId') workspaceId:string,@Param('documentId') id:string) {
    return this.db.withWorkspace(user,workspaceId,['client_admin','operations_admin'],async(client)=>{
      const result=await client.query(`UPDATE documents SET archived_at=now(),updated_at=now() WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL RETURNING id`,[id,workspaceId]);
      if(!result.rows[0])return notFound();
      await addAudit(client,user.id,'document.archived','document',id);
      return {status:'archived',documentId:id};
    });
  }
}
