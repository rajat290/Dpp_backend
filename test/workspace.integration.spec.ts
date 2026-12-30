import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CoreController } from '../src/core.controller';
import { CatalogController } from '../src/catalog.controller';
import { DatabaseService, AppPrincipal } from '../src/database/database.service';

test('customer workspace provisioning and core records are tenant-scoped', {
  skip: process.env.CATALOG_INTEGRATION_TESTS !== 'true',
}, async () => {
  if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('TEST_ADMIN_DATABASE_URL is required.');
  const admin = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, max: 1 });
  const db = new DatabaseService();
  const core = new CoreController(db);
  const catalog = new CatalogController(db);
  const suffix = randomUUID();
  const makePrincipal = async (label: string): Promise<AppPrincipal> => {
    const id = randomUUID();
    const email = `workspace-${label}-${suffix}@example.test`;
    await admin.query(
      `INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name)
       VALUES ($1,'integration-test',$2,$3,now(),$4)`,
      [id, id, email, label],
    );
    return { id, issuer: 'integration-test', subject: id, email, displayName: label, platformRole: 'user' };
  };

  try {
    const owner = await makePrincipal('owner');
    const other = await makePrincipal('other');
    const contributor = await makePrincipal('contributor');
    const created = await core.createWorkspace(owner, {
      legalName: `Test Company ${suffix.slice(0, 8)}`,
      displayName: `Test Workspace ${suffix.slice(0, 8)}`,
      countryCode: 'IN',
      industry: 'Apparel',
      businessEmail: owner.email,
    });
    const workspaceId = created.workspaceId;
    const tenantTables = [
      'workspaces','organizations','app_users','workspace_memberships','internal_workspace_assignments',
      'workspace_invitations','audit_events','supplier_relationships','products','materials',
      'product_components','product_component_suppliers','documents','document_versions','document_links',
      'data_requests','request_submissions','traceability_links','traceability_evidence','passports',
      'passport_versions','identifiers','qr_assets','supplier_memberships','supplier_invitations',
      'request_reviews','document_review_events',
    ];
    const rls = await admin.query(
      'SELECT relname,relrowsecurity FROM pg_class WHERE relname = ANY($1::text[])',
      [tenantTables],
    );
    assert.equal(rls.rowCount, tenantTables.length);
    for (const table of rls.rows as Array<{ relname: string; relrowsecurity: boolean }>) {
      assert.equal(table.relrowsecurity, true, `RLS must be enabled for ${table.relname}`);
    }
    const membershipClient = await admin.connect();
    try {
      await membershipClient.query('BEGIN');
      await membershipClient.query("SELECT set_config('app.workspace_id',$1,true)", [workspaceId]);
      await membershipClient.query(
        "INSERT INTO workspace_memberships(workspace_id,user_id,role,status) VALUES ($1,$2,'client_contributor','active')",
        [workspaceId, contributor.id],
      );
      await membershipClient.query('COMMIT');
    } catch (error) {
      await membershipClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      membershipClient.release();
    }
    assert.equal(created.status, 'onboarding');
    const ownerWorkspaces = await core.workspaces(owner);
    assert.equal(ownerWorkspaces.items.some((item: { id: string }) => item.id === workspaceId), true);
    const profile = await core.workspace(owner, workspaceId);
    assert.equal(profile.displayName, `Test Workspace ${suffix.slice(0, 8)}`);

    const product = await catalog.createProduct(owner, workspaceId, { name: 'Organic cotton T-shirt', productCode: `SKU-${suffix.slice(0, 8)}` });
    assert.equal((await core.workspace(contributor, workspaceId)).id, workspaceId);
    assert.equal((await catalog.listProducts(contributor, workspaceId, { limit: '20', offset: '0' })).items.some((item: { id: string }) => item.id === product.id), true);
    await assert.rejects(() => catalog.createProduct(contributor, workspaceId, { name: 'Contributor must not create' }));
    await assert.rejects(() => core.updateWorkspace(contributor, workspaceId, { industry: 'Unauthorized edit' }));
    const material = await catalog.createMaterial(owner, workspaceId, { name: 'Organic cotton', materialType: 'Cotton', recycledClassification: 'unknown' });
    const supplier = await catalog.createSupplier(owner, workspaceId, { legalName: `Supplier ${suffix.slice(0, 8)}`, displayName: 'Cotton Mill', countryCode: 'IN' });
    const updatedProduct = await catalog.updateProduct(owner, workspaceId, product.id, { category: 'Apparel' });
    assert.equal(updatedProduct.category, 'Apparel');
    const updatedMaterial = await catalog.updateMaterial(owner, workspaceId, material.id, { reviewStatus: 'reviewed' });
    assert.equal(updatedMaterial.review_status, 'reviewed');
    const updatedSupplier = await catalog.updateSupplier(owner, workspaceId, supplier.id, { displayName: 'Cotton Mill Updated', status: 'under_review' });
    assert.equal(updatedSupplier.display_name, 'Cotton Mill Updated');
    const component = await catalog.addComponent(owner, workspaceId, product.id, { materialId: material.id, compositionPercent: 100 });
    await catalog.addComponentSupplier(owner, workspaceId, product.id, component.id, { supplierRelationshipId: supplier.id, supplierRole: 'material_supplier' });

    const productDetail = await catalog.getProduct(owner, workspaceId, product.id);
    assert.equal(productDetail.components.length, 1);
    assert.equal(productDetail.components[0].material_name, 'Organic cotton');
    const products = await catalog.listProducts(owner, workspaceId, { limit: '20', offset: '0' });
    assert.equal(products.items.some((item: { id: string }) => item.id === product.id), true);
    const searchedProducts = await catalog.listProducts(owner, workspaceId, { limit: '20', offset: '0', search: 'SKU-' });
    assert.equal(searchedProducts.items.some((item: { id: string }) => item.id === product.id), true);
    const unmatchedProducts = await catalog.listProducts(owner, workspaceId, { limit: '20', offset: '0', search: 'no-such-product' });
    assert.equal(unmatchedProducts.items.length, 0);
    const materials = await catalog.listMaterials(owner, workspaceId, { limit: '20', offset: '0' });
    assert.equal(materials.items.some((item: { id: string }) => item.id === material.id), true);
    const searchedMaterials = await catalog.listMaterials(owner, workspaceId, { limit: '20', offset: '0', search: 'Organic cotton' });
    assert.equal(searchedMaterials.items.some((item: { id: string }) => item.id === material.id), true);
    const suppliers = await catalog.listSuppliers(owner, workspaceId, { limit: '20', offset: '0' });
    assert.equal(suppliers.items.some((item: { id: string }) => item.id === supplier.id), true);
    const searchedSuppliers = await catalog.listSuppliers(owner, workspaceId, { limit: '20', offset: '0', search: 'Cotton Mill Updated' });
    assert.equal(searchedSuppliers.items.some((item: { id: string }) => item.id === supplier.id), true);

    await core.updateWorkspace(owner, workspaceId, { industry: 'Textiles' });
    assert.equal((await core.workspace(owner, workspaceId)).industry, 'Textiles');
    await assert.rejects(() => core.workspace(other, workspaceId));
    await assert.rejects(() => catalog.getProduct(other, workspaceId, product.id));
    await assert.rejects(() => catalog.createProduct(other, workspaceId, { name: 'Unauthorized product' }));

    const overview = await catalog.overview(owner, workspaceId);
    assert.equal(overview.metrics.products, 1);
    assert.equal(overview.metrics.materials, 1);
    assert.equal(overview.metrics.suppliers, 1);
    const analytics = await catalog.reportsAnalytics(owner, workspaceId, '90');
    assert.equal(analytics.periodDays, 90);
    assert.equal(analytics.summary.totalProducts, 1);
    assert.equal(analytics.summary.totalMaterials, 1);
    assert.equal(analytics.summary.totalSuppliers, 1);
    assert.equal(analytics.products.length, 1);
    assert.equal(analytics.products[0].hasProductCode, true);
    assert.equal(analytics.products[0].hasMinimumReviewedCoverage, false);
    assert.equal(analytics.suppliers[0].totalRequests, 0);
    await assert.rejects(() => catalog.reportsAnalytics(other, workspaceId, '90'));

  } finally {
    await db.onModuleDestroy();
    await admin.end();
  }
});
