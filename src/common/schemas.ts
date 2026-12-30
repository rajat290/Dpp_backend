import { z } from 'zod';

export const uuidSchema = z.string().uuid();
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
  search: z.string().trim().max(120).optional(),
});

export const supplierCreateSchema = z.object({
  legalName: z.string().trim().min(2).max(200),
  displayName: z.string().trim().min(2).max(200),
  countryCode: z.string().trim().length(2).optional(),
  supplierType: z.string().trim().max(80).optional(),
  category: z.string().trim().max(120).optional(),
  contactName: z.string().trim().max(160).optional(),
  businessEmail: z.string().email().max(254).optional(),
  phone: z.string().trim().max(40).optional(),
  address: z.record(z.string(), z.unknown()).optional(),
  manufacturingCapabilities: z.string().trim().max(2000).optional(),
});
export const supplierPatchSchema = supplierCreateSchema.partial().extend({
  status: z.enum(['not_started', 'invited', 'in_progress', 'submitted', 'under_review', 'needs_clarification', 'approved', 'inactive']).optional(),
  notes: z.string().max(4000).optional(),
});

export const productCreateSchema = z.object({
  name: z.string().trim().min(2).max(240),
  productCode: z.string().trim().max(100).optional(),
  styleNumber: z.string().trim().max(100).optional(),
  sku: z.string().trim().max(100).optional(),
  category: z.string().trim().max(120).optional(),
  description: z.string().trim().max(5000).optional(),
  brandReference: z.string().trim().max(160).optional(),
  manufacturingCompany: z.string().trim().max(240).optional(),
  manufacturingLocation: z.record(z.string(), z.unknown()).optional(),
  specifications: z.record(z.string(), z.unknown()).optional(),
});
export const productPatchSchema = productCreateSchema.partial().extend({ status: z.enum(['draft', 'active', 'archived']).optional() });

export const materialCreateSchema = z.object({
  name: z.string().trim().min(2).max(240),
  materialType: z.string().trim().max(120).optional(),
  category: z.string().trim().max(120).optional(),
  composition: z.record(z.string(), z.unknown()).optional(),
  origin: z.record(z.string(), z.unknown()).optional(),
  recycledClassification: z.enum(['recycled', 'virgin', 'mixed', 'unknown']).optional(),
  dataSource: z.string().trim().max(240).optional(),
});
export const materialPatchSchema = materialCreateSchema.partial().extend({
  reviewStatus: z.enum(['not_reviewed', 'supplier_reported', 'customer_provided', 'reviewed', 'evidence_supported', 'needs_clarification', 'rejected']).optional(),
});

export const componentCreateSchema = z.object({
  materialId: z.string().uuid(),
  componentName: z.string().trim().max(160).optional(),
  compositionPercent: z.number().min(0).max(100).optional(),
  quantity: z.number().min(0).optional(),
  quantityUnit: z.string().trim().max(40).optional(),
  quantityBasis: z.string().trim().max(120).optional(),
  compositionDeclaredComplete: z.boolean().default(false),
});
export const componentSupplierSchema = z.object({ supplierRelationshipId: z.string().uuid(), supplierRole: z.string().trim().min(2).max(80).default('material_supplier') });

export const documentCreateSchema = z.object({
  name: z.string().trim().min(2).max(240),
  documentType: z.string().trim().min(2).max(120),
  issuer: z.string().trim().max(240).optional(),
  referenceNumber: z.string().trim().max(120).optional(),
  issuedOn: z.string().date().optional(),
  expiresOn: z.string().date().optional(),
  supplierRelationshipId: z.string().uuid().optional(),
  productId: z.string().uuid().optional(),
  materialId: z.string().uuid().optional(),
  productComponentId: z.string().uuid().optional(),
  purpose: z.string().trim().max(240).optional(),
  visibility: z.enum(['internal', 'workspace', 'supplier']).default('workspace'),
}).refine((value) => [value.supplierRelationshipId, value.productId, value.materialId, value.productComponentId].filter(Boolean).length === 1, 'Select exactly one supplier, product, material, or product component record.');

export const documentMetadataPatchSchema = z.object({
  name: z.string().trim().min(2).max(240).optional(),
  documentType: z.string().trim().min(2).max(120).optional(),
  issuer: z.string().trim().max(240).nullable().optional(),
  referenceNumber: z.string().trim().max(120).nullable().optional(),
  issuedOn: z.string().date().nullable().optional(),
  expiresOn: z.string().date().nullable().optional(),
  visibility: z.enum(['internal', 'workspace', 'supplier']).optional(),
}).refine((value) => Object.keys(value).length > 0, 'At least one document field must be provided.');

export const documentReviewSchema = z.object({
  status: z.enum(['under_review', 'accepted', 'rejected', 'expired', 'superseded']),
  purpose: z.string().trim().max(240).optional(),
  notes: z.string().trim().max(2000).optional(),
});

export const requestCreateSchema = z.object({
  supplierRelationshipId: z.string().uuid(),
  title: z.string().trim().min(2).max(240),
  instructions: z.string().trim().max(5000).optional(),
  requestedFields: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
  requestedDocumentTypes: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
  deadline: z.string().date().optional(),
});
export const requestStatusSchema = z.object({ status: z.enum(['sent', 'closed', 'cancelled']) });
export const requestReviewSchema = z.object({ decision: z.enum(['accepted', 'needs_clarification', 'closed']), notes: z.string().trim().max(3000).optional() });
export const submissionSchema = z.object({
  answers: z.record(z.string(), z.unknown()).default({}),
});

export const traceabilityCreateSchema = z.object({
  productId: z.string().uuid().optional(),
  materialId: z.string().uuid().optional(),
  supplierRelationshipId: z.string().uuid().optional(),
  productComponentId: z.string().uuid().optional(),
  productionStage: z.string().trim().max(120).optional(),
  relationshipType: z.string().trim().min(2).max(120),
  facilityName: z.string().trim().max(240).optional(),
  facilityLocation: z.record(z.string(), z.unknown()).optional(),
  source: z.string().trim().max(240).optional(),
  status: z.enum(['unknown', 'reported', 'customer_provided', 'reviewed', 'evidence_supported', 'needs_clarification']).default('reported'),
  confidence: z.number().min(0).max(1).optional(),
  effectiveFrom: z.string().date().optional(),
  effectiveTo: z.string().date().optional(),
  evidenceDocumentId: z.string().uuid().optional(),
}).refine((value) => [value.productId, value.materialId, value.supplierRelationshipId, value.productComponentId].filter(Boolean).length >= 2, 'At least two connected entities are required.');

export const passportCreateSchema = z.object({ productId: z.string().uuid(), schemaVersion: z.string().trim().min(1).max(80).default('textile-apparel-v1') });
export const passportSnapshotSchema = z.object({
  fields: z.array(z.enum(['product.name', 'product.productCode', 'product.category', 'product.description', 'product.specifications', 'product.manufacturingCompany', 'product.manufacturingLocation', 'materials'])).min(1).max(8),
});
export const identifierCreateSchema = z.object({ scope: z.enum(['product', 'batch']), batchReference: z.string().trim().max(120).optional() })
  .refine((value) => value.scope === 'batch' ? Boolean(value.batchReference) : !value.batchReference, 'Batch identifiers need a batch reference; product identifiers do not.');
export const supplierProfilePatchSchema = z.object({
  displayName: z.string().trim().min(2).max(200).optional(),
  supplierType: z.string().trim().max(80).optional(),
  category: z.string().trim().max(120).optional(),
  contactName: z.string().trim().max(160).optional(),
  businessEmail: z.string().email().max(254).optional(),
  phone: z.string().trim().max(40).optional(),
  address: z.record(z.string(), z.unknown()).optional(),
  manufacturingCapabilities: z.string().trim().max(2000).optional(),
}).refine((value) => Object.values(value).some((item) => item !== undefined), 'At least one supplier profile field is required.');
export const supplierInviteSchema = z.object({ email: z.string().email().max(254) });
export const supplierInviteAcceptSchema = z.object({ workspaceId: z.string().uuid(), invitationToken: z.string().min(32).max(256) });
export const membershipInviteSchema = z.object({ email: z.string().email().max(254), role: z.enum(['client_admin','client_contributor']) });
export const membershipInviteAcceptSchema = z.object({ workspaceId: z.string().uuid(), invitationToken: z.string().min(32).max(256) });

export const workspaceCreateSchema = z.object({
  legalName: z.string().trim().min(2).max(240),
  displayName: z.string().trim().min(2).max(240),
  countryCode: z.string().trim().length(2).optional(),
  industry: z.string().trim().max(160).optional(),
  businessEmail: z.string().email().max(254).optional(),
});
export const workspacePatchSchema = z.object({
  legalName: z.string().trim().min(2).max(240).optional(),
  displayName: z.string().trim().min(2).max(240).optional(),
  countryCode: z.string().trim().length(2).optional(),
  industry: z.string().trim().max(160).optional(),
  businessEmail: z.string().email().max(254).optional(),
  phone: z.string().trim().max(40).optional(),
  website: z.string().url().max(500).optional(),
  address: z.record(z.string(), z.unknown()).optional(),
});

export const devSessionSchema = z.object({
  email: z.string().email().max(254).default('admin@local.test'),
  name: z.string().trim().min(2).max(120).default('Local Administrator'),
  secret: z.string().min(32).max(256),
});


export const adminAssignmentCreateSchema = z.object({
  workspaceId: z.string().uuid(),
  email: z.string().trim().email().max(254),
});
export const uuidParamSchema = z.string().uuid();

export const workspacePlanUpdateSchema = z.object({
  planKey: z.enum(['foundation', 'operations', 'enterprise']),
});
