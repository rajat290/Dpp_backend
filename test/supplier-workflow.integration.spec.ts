import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreController } from '../src/core.controller';
import { CatalogController } from '../src/catalog.controller';
import { WorkflowController } from '../src/workflow.controller';
import { FilesController } from '../src/files.controller';
import { DatabaseService, AppPrincipal } from '../src/database/database.service';

test('supplier invitation, assigned requests, submissions and customer review are tenant-scoped', {
  skip: process.env.SUPPLIER_WORKFLOW_INTEGRATION_TESTS !== 'true',
}, async () => {
  if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('TEST_ADMIN_DATABASE_URL is required.');
  const admin = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, max: 1 });
  const db = new DatabaseService();
  const core = new CoreController(db);
  const catalog = new CatalogController(db);
  const workflow = new WorkflowController(db);
  const files = new FilesController(db);
  const originalFileRoot = process.env.PRIVATE_FILE_ROOT;
  const fileRoot = await mkdtemp(join(tmpdir(), 'dpp-supplier-evidence-'));
  process.env.PRIVATE_FILE_ROOT = fileRoot;
  const suffix = randomUUID();
  const makePrincipal = async (label: string): Promise<AppPrincipal> => {
    const id = randomUUID();
    const email = `supplier-${label}-${suffix}@example.test`;
    await admin.query(`INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name) VALUES ($1,'supplier-integration',$2,$3,now(),$4)`, [id,id,email,label]);
    return { id, issuer: 'supplier-integration', subject: id, email, displayName: label, platformRole: 'user' };
  };
  try {
    const owner = await makePrincipal('customer');
    const supplierUser = await makePrincipal('supplier');
    const unrelatedUser = await makePrincipal('unrelated');
    const created = await core.createWorkspace(owner, { legalName: `Supplier Test ${suffix.slice(0,8)}`, displayName: `Supplier Workspace ${suffix.slice(0,8)}`, countryCode: 'IN', industry: 'Textiles' });
    const workspaceId = created.workspaceId;
    const supplier = await catalog.createSupplier(owner, workspaceId, { legalName: `Mill ${suffix.slice(0,8)}`, displayName: 'Integration Cotton Mill', countryCode: 'IN' });
    const invitation = await workflow.inviteSupplier(owner, workspaceId, supplier.id, { email: supplierUser.email });
    assert.equal(typeof invitation.invitationToken, 'string');
    const accepted = await workflow.acceptSupplierInvitation(supplierUser, { workspaceId, invitationToken: invitation.invitationToken });
    assert.equal(accepted.status, 'accepted');
    const invitations = await workflow.listSupplierInvitations(owner, workspaceId, supplier.id);
    assert.equal(invitations.items.some((item: { email: string; status: string }) => item.email === supplierUser.email && item.status === 'accepted'), true);
    const revocable = await workflow.inviteSupplier(owner, workspaceId, supplier.id, { email: unrelatedUser.email });
    await workflow.revokeSupplierInvitation(owner, workspaceId, supplier.id, revocable.invitationId);
    const invitationHistory = await workflow.listSupplierInvitations(owner, workspaceId, supplier.id);
    assert.equal(invitationHistory.items.some((item: { id: string; status: string }) => item.id === revocable.invitationId && item.status === 'revoked'), true);
    const supplierProfile = await workflow.getSupplierProfile(supplierUser, workspaceId, supplier.id);
    assert.equal(supplierProfile.displayName, 'Integration Cotton Mill');
    const updatedProfile = await workflow.updateSupplierProfile(supplierUser, workspaceId, supplier.id, { contactName: 'Supplier Contact', manufacturingCapabilities: 'Organic cotton spinning' });
    assert.equal(updatedProfile.contactName, 'Supplier Contact');
    await assert.rejects(() => workflow.getSupplierProfile(unrelatedUser, workspaceId, supplier.id));
    await assert.rejects(() => workflow.updateSupplierProfile(unrelatedUser, workspaceId, supplier.id, { contactName: 'Unauthorized' }));
    const supplierWorkspaces = await workflow.supplierWorkspaces(supplierUser);
    assert.equal(supplierWorkspaces.items.some((item: { workspaceId: string }) => item.workspaceId === workspaceId), true);

    const createdRequest = await workflow.createRequest(owner, workspaceId, { supplierRelationshipId: supplier.id, title: 'Material origin declaration', instructions: 'Provide the fibre composition and country of origin.', requestedFields: ['fibreComposition', 'countryOfOrigin'], requestedDocumentTypes: [] });
    const sent = await workflow.sendRequest(owner, workspaceId, createdRequest.id);
    assert.equal(sent.status, 'sent');
    const assigned = await workflow.supplierRequests(supplierUser, workspaceId);
    assert.equal(assigned.items.some((item: { id: string }) => item.id === createdRequest.id), true);
    await assert.rejects(() => workflow.supplierRequests(unrelatedUser, workspaceId));
    await assert.rejects(() => workflow.getSupplierRequest(unrelatedUser, workspaceId, createdRequest.id));

    const submission = await workflow.submitRequest(supplierUser, workspaceId, createdRequest.id, { answers: { fibreComposition: '100% organic cotton', countryOfOrigin: 'India' } });
    assert.equal(submission.status, 'submitted');
    const detail = await workflow.getCustomerRequest(owner, workspaceId, createdRequest.id);
    assert.equal(detail.submissions.length, 1);
    assert.equal(detail.submissions[0].answers.fibreComposition, '100% organic cotton');
    const reviewed = await workflow.reviewRequest(owner, workspaceId, createdRequest.id, { decision: 'accepted', notes: 'Reviewed for completeness.' });
    assert.equal(reviewed.request.status, 'accepted');
    const afterReview = await workflow.getCustomerRequest(owner, workspaceId, createdRequest.id);
    assert.equal(afterReview.reviews.length, 1);
    const supplierRequestDetail = await workflow.getSupplierRequest(supplierUser, workspaceId, createdRequest.id);
    assert.equal(supplierRequestDetail.reviews[0].notes, 'Reviewed for completeness.');

    const evidenceRequest = await workflow.createRequest(owner, workspaceId, { supplierRelationshipId: supplier.id, title: 'GOTS certificate upload', requestedFields: ['certificateReference'], requestedDocumentTypes: ['GOTS certificate'] });
    await workflow.sendRequest(owner, workspaceId, evidenceRequest.id);
    await assert.rejects(() => workflow.submitRequest(supplierUser, workspaceId, evidenceRequest.id, { answers: { certificateReference: 'GOTS-2026-001' } }));
    const pdf = Buffer.from('%PDF-1.4\\n% supplier evidence test');
    await files.uploadRequestEvidence(supplierUser, workspaceId, evidenceRequest.id, { buffer: pdf, size: pdf.byteLength, originalname: 'GOTS-certificate.pdf' } as Express.Multer.File, { name: 'GOTS certificate.pdf', documentType: 'GOTS certificate' });
    const evidenceSubmission = await workflow.submitRequest(supplierUser, workspaceId, evidenceRequest.id, { answers: { certificateReference: 'GOTS-2026-001' } });
    assert.equal(evidenceSubmission.status, 'submitted');
    const evidenceDetail = await workflow.getCustomerRequest(owner, workspaceId, evidenceRequest.id);
    assert.equal(evidenceDetail.evidence.length, 1);
    assert.equal(evidenceDetail.evidence[0].documentType, 'GOTS certificate');

    const libraryDocument = await catalog.createDocument(owner, workspaceId, {
      name: 'Organic cotton certificate', documentType: 'GOTS certificate',
      issuer: 'Certification Body', referenceNumber: 'GOTS-2026-001',
      issuedOn: '2026-01-01', expiresOn: '2030-01-01',
      supplierRelationshipId: supplier.id, visibility: 'workspace', purpose: 'Material sourcing evidence',
    });
    const documentFile = Buffer.from('%PDF-1.4\\n% workspace document library test');
    await files.uploadDocumentVersion(owner, workspaceId, libraryDocument.id, {
      buffer: documentFile, size: documentFile.byteLength, originalname: 'organic-cotton.pdf',
    } as Express.Multer.File, { name: 'Organic cotton certificate.pdf' });
    const libraryPage = await catalog.listDocuments(owner, workspaceId, { limit: 50, offset: 0 });
    assert.equal(libraryPage.items.some((item: { id: string }) => item.id === libraryDocument.id), true);
    const libraryDetail = await catalog.getDocument(owner, workspaceId, libraryDocument.id);
    assert.equal(libraryDetail.versions.length, 1);
    assert.equal(libraryDetail.links[0].supplierRelationshipId, supplier.id);
    const metadataUpdate = await catalog.updateDocument(owner, workspaceId, libraryDocument.id, { issuer: 'Updated Certification Body', referenceNumber: 'GOTS-2026-002' });
    assert.equal(metadataUpdate.issuer, 'Updated Certification Body');
    const documentReview = await catalog.reviewDocument(owner, workspaceId, libraryDocument.id, { status: 'accepted', purpose: 'Material sourcing evidence', notes: 'Certificate checked.' });
    assert.equal(documentReview.status, 'accepted');
    const approvedDetail = await catalog.getDocument(owner, workspaceId, libraryDocument.id);
    assert.equal(approvedDetail.reviews.length, 1);
    assert.equal(approvedDetail.reviews[0].notes, 'Certificate checked.');

    const downloadHeaders: Record<string, string> = {};
    let downloaded: Buffer | undefined;
    const responseStub = {
      setHeader: (key: string, value: string) => { downloadHeaders[key] = value; },
      send: (value: Buffer) => { downloaded = value; },
    } as never;
    await files.downloadDocument(owner, workspaceId, libraryDocument.id, responseStub);
    assert.equal(downloaded?.equals(documentFile), true);
    assert.equal(downloadHeaders['X-Content-Type-Options'], 'nosniff');
    await assert.rejects(() => catalog.getDocument(unrelatedUser, workspaceId, libraryDocument.id));
    await assert.rejects(() => files.downloadDocument(unrelatedUser, workspaceId, libraryDocument.id, responseStub));

    const replacement = Buffer.from('%PDF-1.4\\n% replacement document version');
    await files.uploadDocumentVersion(owner, workspaceId, libraryDocument.id, {
      buffer: replacement, size: replacement.byteLength, originalname: 'organic-cotton-v2.pdf',
    } as Express.Multer.File, { name: 'Organic cotton certificate.pdf' });
    const replacementDetail = await catalog.getDocument(owner, workspaceId, libraryDocument.id);
    assert.equal(replacementDetail.versions.length, 2);
    assert.equal(replacementDetail.versions[0].versionNumber, 2);
    assert.equal(replacementDetail.status, 'received');
    assert.equal(replacementDetail.reviewStatus, 'not_reviewed');
    assert.equal(replacementDetail.reviews.length, 1);

    const traceabilityDocument = await catalog.createDocument(owner, workspaceId, {
      name: 'Traceability supporting certificate', documentType: 'Supplier declaration',
      supplierRelationshipId: supplier.id, visibility: 'workspace', purpose: 'Material sourcing traceability',
    });
    const traceabilityPdf = Buffer.from('%PDF-1.4\\n% traceability supporting evidence');
    await files.uploadDocumentVersion(owner, workspaceId, traceabilityDocument.id, {
      buffer: traceabilityPdf, size: traceabilityPdf.byteLength, originalname: 'traceability-evidence.pdf',
    } as Express.Multer.File, { name: 'Traceability supporting certificate.pdf' });
    await catalog.reviewDocument(owner, workspaceId, traceabilityDocument.id, {
      status: 'accepted', purpose: 'Material sourcing traceability', notes: 'Evidence reviewed for traceability integration test.',
    });

    const product = await catalog.createProduct(owner, workspaceId, { name: 'Passport test tee', productCode: 'TEE-INT-001', category: 'Apparel', description: 'Integration test product' });
    const material = await catalog.createMaterial(owner, workspaceId, { name: 'Organic cotton', materialType: 'Cotton', category: 'Fibre', recycledClassification: 'virgin', dataSource: 'Supplier declaration' });
    await catalog.addComponent(owner, workspaceId, product.id, { materialId: material.id, compositionPercent: 100 });
    const traceability = await workflow.createTraceability(owner, workspaceId, {
      productId: product.id, materialId: material.id, supplierRelationshipId: supplier.id,
      relationshipType: 'material sourcing', productionStage: 'fibre sourcing',
      source: 'supplier declaration', status: 'evidence_supported', evidenceDocumentId: traceabilityDocument.id,
    });
    assert.equal(traceability.status, 'evidence_supported');
    const traceabilityPage = await workflow.listTraceability(owner, workspaceId);
    const listedTraceability = traceabilityPage.items.find((item: { id: string }) => item.id === traceability.id);
    assert.equal(listedTraceability.evidence.some((item: { documentId: string }) => item.documentId === traceabilityDocument.id), true);
    await assert.rejects(() => workflow.listTraceability(unrelatedUser, workspaceId));

    const passport = await workflow.createPassport(owner, workspaceId, { productId: product.id, schemaVersion: 'textile-apparel-v1' });
    const passportVersion = await workflow.createPassportVersion(owner, workspaceId, passport.id, { fields: ['product.name', 'product.productCode', 'product.category', 'materials'] });
    assert.equal(passportVersion.publicSnapshot.data.productName, 'Passport test tee');
    assert.equal('productId' in passportVersion.publicSnapshot, false);
    assert.equal(passportVersion.publicSnapshot.data.materials[0].name, 'Organic cotton');
    assert.equal('reviewStatus' in passportVersion.publicSnapshot.data.materials[0], false);
    const passportDetail = await workflow.getPassport(owner, workspaceId, passport.id);
    assert.equal(passportDetail.versions.length, 1);
    await assert.rejects(() => workflow.getPassport(unrelatedUser, workspaceId, passport.id));
    const approvedPassportVersion = await workflow.approvePassport(owner, workspaceId, passport.id, passportVersion.id);
    assert.ok(approvedPassportVersion.approvedAt);
    const published = await workflow.publishPassport(owner, workspaceId, passport.id, passportVersion.id);
    assert.equal(published.published, true);
    const originalQrRoot = process.env.PRIVATE_QR_ROOT;
    const originalPublicBase = process.env.PUBLIC_PASSPORT_BASE_URL;
    process.env.PRIVATE_QR_ROOT = fileRoot;
    process.env.PUBLIC_PASSPORT_BASE_URL = 'https://passport.example.test/p';
    try {
      const identifier = await workflow.createIdentifier(owner, workspaceId, passport.id, { scope: 'product' });
      assert.equal(identifier.status, 'active');
      assert.match(identifier.targetUrl, new RegExp(identifier.token));
      const publicResult = await workflow.publicPassport(identifier.token);
      assert.equal(publicResult.passport.data.productName, 'Passport test tee');
      const secondVersion = await workflow.createPassportVersion(owner, workspaceId, passport.id, { fields: ['product.name','product.description'] });
      await assert.rejects(() => workflow.publishPassport(owner, workspaceId, passport.id, passportVersion.id));
      await workflow.approvePassport(owner, workspaceId, passport.id, secondVersion.id);
      await workflow.publishPassport(owner, workspaceId, passport.id, secondVersion.id);
      const updatedPublicResult = await workflow.publicPassport(identifier.token);
      assert.equal(updatedPublicResult.passport.data.description, 'Integration test product');
      const qrHeaders: Record<string, string> = {};
      let qrContents: Buffer | undefined;
      const qrResponse = { setHeader: (key: string, value: string) => { qrHeaders[key] = value; }, send: (value: Buffer) => { qrContents = value; } } as never;
      await workflow.downloadQr(owner, workspaceId, identifier.id, qrResponse);
      assert.match(qrContents?.toString('utf8') ?? '', /<svg/);
      assert.equal(qrHeaders['Content-Type'], 'image/svg+xml');
      await assert.rejects(() => workflow.unpublishPassport(owner, workspaceId, passport.id, { versionId: passportVersion.id }));
      await workflow.unpublishPassport(owner, workspaceId, passport.id, { versionId: secondVersion.id });
      await assert.rejects(() => workflow.publicPassport(identifier.token));
    } finally {
      if (originalQrRoot === undefined) delete process.env.PRIVATE_QR_ROOT; else process.env.PRIVATE_QR_ROOT = originalQrRoot;
      if (originalPublicBase === undefined) delete process.env.PUBLIC_PASSPORT_BASE_URL; else process.env.PUBLIC_PASSPORT_BASE_URL = originalPublicBase;
    }

    await assert.rejects(() => workflow.getCustomerRequest(unrelatedUser, workspaceId, createdRequest.id));
  } finally {
    if (originalFileRoot === undefined) delete process.env.PRIVATE_FILE_ROOT; else process.env.PRIVATE_FILE_ROOT = originalFileRoot;
    await rm(fileRoot, { recursive: true, force: true });
    await db.onModuleDestroy();
    await admin.end();
  }
});
