-- Core DPP workflow entities. Apply after 0001_platform_foundation.sql.
-- Run as the dedicated migration owner; runtime must use a non-owner role.
BEGIN;

CREATE TYPE supplier_status AS ENUM ('not_started', 'invited', 'in_progress', 'submitted', 'under_review', 'needs_clarification', 'approved', 'inactive');
CREATE TYPE record_review_status AS ENUM ('not_reviewed', 'supplier_reported', 'customer_provided', 'reviewed', 'evidence_supported', 'needs_clarification', 'rejected');
CREATE TYPE product_status AS ENUM ('draft', 'active', 'archived');
CREATE TYPE document_status AS ENUM ('requested', 'pending', 'received', 'under_review', 'accepted', 'rejected', 'expired', 'superseded');
CREATE TYPE request_status AS ENUM ('draft', 'sent', 'in_progress', 'submitted', 'under_review', 'needs_clarification', 'accepted', 'closed', 'cancelled');
CREATE TYPE traceability_status AS ENUM ('unknown', 'reported', 'customer_provided', 'reviewed', 'evidence_supported', 'needs_clarification');
CREATE TYPE passport_status AS ENUM ('draft', 'awaiting_approval', 'published', 'unpublished', 'archived');
CREATE TYPE identifier_status AS ENUM ('active', 'revoked');

CREATE TABLE supplier_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL,
  normalized_name text NOT NULL,
  country_code char(2),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, normalized_name)
);

CREATE TABLE supplier_relationships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  supplier_identity_id uuid NOT NULL REFERENCES supplier_identities(id) ON DELETE RESTRICT,
  display_name text NOT NULL,
  supplier_type text,
  category text,
  contact_name text,
  business_email text,
  phone text,
  address jsonb NOT NULL DEFAULT '{}'::jsonb,
  manufacturing_capabilities text,
  status supplier_status NOT NULL DEFAULT 'not_started',
  completeness_definition jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes text,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (workspace_id, supplier_identity_id),
  UNIQUE (id, workspace_id)
);
CREATE INDEX supplier_relationships_workspace_status_idx ON supplier_relationships(workspace_id, status) WHERE archived_at IS NULL;

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  name text NOT NULL,
  product_code text,
  style_number text,
  sku text,
  category text,
  description text,
  brand_reference text,
  product_image_document_id uuid,
  manufacturing_company text,
  manufacturing_location jsonb NOT NULL DEFAULT '{}'::jsonb,
  specifications jsonb NOT NULL DEFAULT '{}'::jsonb,
  specification_schema_version text NOT NULL DEFAULT 'textile-apparel-v1',
  status product_status NOT NULL DEFAULT 'draft',
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX products_workspace_code_unique ON products(workspace_id, product_code) WHERE product_code IS NOT NULL AND archived_at IS NULL;
CREATE INDEX products_workspace_status_idx ON products(workspace_id, status) WHERE archived_at IS NULL;

CREATE TABLE materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  name text NOT NULL,
  material_type text,
  category text,
  composition jsonb NOT NULL DEFAULT '{}'::jsonb,
  origin jsonb NOT NULL DEFAULT '{}'::jsonb,
  recycled_classification text CHECK (recycled_classification IS NULL OR recycled_classification IN ('recycled', 'virgin', 'mixed', 'unknown')),
  data_source text,
  review_status record_review_status NOT NULL DEFAULT 'not_reviewed',
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (id, workspace_id)
);
CREATE INDEX materials_workspace_name_idx ON materials(workspace_id, name) WHERE archived_at IS NULL;

CREATE TABLE product_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL,
  material_id uuid NOT NULL,
  component_name text,
  composition_percent numeric(7,4) CHECK (composition_percent IS NULL OR (composition_percent >= 0 AND composition_percent <= 100)),
  quantity numeric(18,6) CHECK (quantity IS NULL OR quantity >= 0),
  quantity_unit text,
  quantity_basis text,
  composition_declared_complete boolean NOT NULL DEFAULT false,
  review_status record_review_status NOT NULL DEFAULT 'not_reviewed',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (product_id, workspace_id) REFERENCES products(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (material_id, workspace_id) REFERENCES materials(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (id, workspace_id)
);
CREATE INDEX product_components_product_idx ON product_components(workspace_id, product_id);

CREATE TABLE product_component_suppliers (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  product_component_id uuid NOT NULL,
  supplier_relationship_id uuid NOT NULL,
  supplier_role text NOT NULL DEFAULT 'material_supplier',
  effective_from date,
  effective_to date,
  review_status record_review_status NOT NULL DEFAULT 'not_reviewed',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  PRIMARY KEY (workspace_id, product_component_id, supplier_relationship_id, supplier_role),
  FOREIGN KEY (product_component_id, workspace_id) REFERENCES product_components(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  name text NOT NULL,
  document_type text NOT NULL,
  issuer text,
  reference_number text,
  issued_on date,
  expires_on date,
  status document_status NOT NULL DEFAULT 'received',
  uploaded_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  review_status record_review_status NOT NULL DEFAULT 'not_reviewed',
  accepted_for_purpose text,
  reviewed_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_notes text,
  visibility text NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('internal', 'workspace', 'supplier')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (id, workspace_id)
);
CREATE INDEX documents_workspace_expiry_idx ON documents(workspace_id, expires_on) WHERE archived_at IS NULL;

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number > 0),
  object_key text NOT NULL,
  checksum_sha256 text NOT NULL,
  media_type text NOT NULL,
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  uploaded_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (document_id, workspace_id) REFERENCES documents(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, document_id, version_number),
  UNIQUE (workspace_id, object_key)
);

CREATE TABLE document_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL,
  supplier_relationship_id uuid,
  product_id uuid,
  material_id uuid,
  product_component_id uuid,
  purpose text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(supplier_relationship_id, product_id, material_id, product_component_id) = 1),
  FOREIGN KEY (document_id, workspace_id) REFERENCES documents(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (product_id, workspace_id) REFERENCES products(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (material_id, workspace_id) REFERENCES materials(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (product_component_id, workspace_id) REFERENCES product_components(id, workspace_id) ON DELETE RESTRICT
);
CREATE INDEX document_links_document_idx ON document_links(workspace_id, document_id);

ALTER TABLE products ADD CONSTRAINT products_image_document_same_workspace_fk
  FOREIGN KEY (product_image_document_id, workspace_id) REFERENCES documents(id, workspace_id) ON DELETE RESTRICT;

CREATE TABLE data_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  supplier_relationship_id uuid NOT NULL,
  title text NOT NULL,
  instructions text,
  requested_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  requested_document_types jsonb NOT NULL DEFAULT '[]'::jsonb,
  deadline date,
  status request_status NOT NULL DEFAULT 'draft',
  invitation_token_hash bytea UNIQUE,
  invitation_expires_at timestamptz,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (id, workspace_id)
);
CREATE INDEX data_requests_workspace_status_idx ON data_requests(workspace_id, status, deadline);

CREATE TABLE request_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  data_request_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number > 0),
  submitted_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  status request_status NOT NULL DEFAULT 'submitted',
  submitted_at timestamptz NOT NULL DEFAULT now(),
  review_notes text,
  reviewed_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  FOREIGN KEY (data_request_id, workspace_id) REFERENCES data_requests(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, data_request_id, version_number),
  UNIQUE (id, workspace_id)
);

CREATE TABLE traceability_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  product_id uuid,
  material_id uuid,
  supplier_relationship_id uuid,
  product_component_id uuid,
  production_stage text,
  relationship_type text NOT NULL,
  facility_name text,
  facility_location jsonb NOT NULL DEFAULT '{}'::jsonb,
  source text,
  status traceability_status NOT NULL DEFAULT 'unknown',
  confidence numeric(5,4) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  effective_from date,
  effective_to date,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(product_id, material_id, supplier_relationship_id, product_component_id) >= 2),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  CHECK (status <> 'evidence_supported' OR reviewed_at IS NOT NULL),
  FOREIGN KEY (product_id, workspace_id) REFERENCES products(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (material_id, workspace_id) REFERENCES materials(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (product_component_id, workspace_id) REFERENCES product_components(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (id, workspace_id)
);
CREATE INDEX traceability_links_workspace_product_idx ON traceability_links(workspace_id, product_id, status);

CREATE TABLE traceability_evidence (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  traceability_link_id uuid NOT NULL,
  document_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, traceability_link_id, document_id),
  FOREIGN KEY (traceability_link_id, workspace_id) REFERENCES traceability_links(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (document_id, workspace_id) REFERENCES documents(id, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE passports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL,
  status passport_status NOT NULL DEFAULT 'draft',
  schema_version text NOT NULL,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (product_id, workspace_id) REFERENCES products(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (id, workspace_id)
);

CREATE TABLE passport_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  passport_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number > 0),
  public_snapshot jsonb NOT NULL,
  content_sha256 text NOT NULL,
  approved_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  published_at timestamptz,
  unpublished_at timestamptz,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (passport_id, workspace_id) REFERENCES passports(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, passport_id, version_number),
  UNIQUE (id, workspace_id),
  CHECK (published_at IS NULL OR (approved_at IS NOT NULL AND approved_by IS NOT NULL))
);

CREATE TABLE identifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  passport_version_id uuid NOT NULL,
  token text NOT NULL UNIQUE,
  scope text NOT NULL CHECK (scope IN ('product', 'batch')),
  batch_reference text,
  status identifier_status NOT NULL DEFAULT 'active',
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (passport_version_id, workspace_id) REFERENCES passport_versions(id, workspace_id) ON DELETE RESTRICT,
  CHECK ((scope = 'batch') OR batch_reference IS NULL),
  UNIQUE (id, workspace_id)
);
CREATE INDEX identifiers_workspace_status_idx ON identifiers(workspace_id, status);

CREATE TABLE qr_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  identifier_id uuid NOT NULL,
  format text NOT NULL CHECK (format IN ('svg', 'png', 'pdf')),
  object_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (identifier_id, workspace_id) REFERENCES identifiers(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, object_key),
  UNIQUE (workspace_id, identifier_id, format)
);

-- Submitted answers and published content are historical records; corrections
-- create a new version rather than rewriting what was reviewed or published.
CREATE FUNCTION prevent_historical_record_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'historical records are immutable';
END;
$$;
CREATE TRIGGER request_submissions_immutable
  BEFORE UPDATE OR DELETE ON request_submissions
  FOR EACH ROW EXECUTE FUNCTION prevent_historical_record_mutation();
CREATE TRIGGER document_versions_immutable
  BEFORE UPDATE OR DELETE ON document_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_historical_record_mutation();
CREATE TRIGGER passport_versions_immutable
  BEFORE UPDATE OR DELETE ON passport_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_historical_record_mutation();
CREATE TRIGGER audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_historical_record_mutation();

-- Every customer-owned row is scoped in PostgreSQL as a second boundary.
-- The API must still authenticate and authorize every request before querying.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'supplier_relationships', 'products', 'materials', 'product_components',
    'product_component_suppliers', 'documents', 'document_versions', 'document_links',
    'data_requests', 'request_submissions', 'traceability_links', 'traceability_evidence',
    'passports', 'passport_versions', 'identifiers', 'qr_assets'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid) WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid)',
      table_name || '_tenant_isolation', table_name
    );
  END LOOP;
END $$;

COMMIT;
