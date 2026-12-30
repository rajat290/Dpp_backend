-- Tighten the runtime role after the initial local database bootstrap. The API
-- has no hard-delete grants and cannot change platform roles or user status.
BEGIN;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM dpp_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM dpp_app;
GRANT USAGE ON SCHEMA public TO dpp_app;

GRANT SELECT ON app_users TO dpp_app;
GRANT INSERT (id, issuer, subject, email, email_verified_at, display_name) ON app_users TO dpp_app;
GRANT UPDATE (email, email_verified_at, display_name, last_seen_at, updated_at) ON app_users TO dpp_app;

GRANT SELECT, INSERT, UPDATE ON organizations, workspaces, workspace_memberships,
  internal_workspace_assignments, workspace_invitations, supplier_relationships,
  products, materials, product_components, product_component_suppliers,
  documents, document_links, data_requests, traceability_links,
  passports, identifiers, qr_assets TO dpp_app;
GRANT SELECT (id), INSERT (legal_name, normalized_name, country_code) ON supplier_identities TO dpp_app;
GRANT SELECT, INSERT ON document_versions, request_submissions, traceability_evidence TO dpp_app;
GRANT SELECT, INSERT ON audit_events TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON passport_versions TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON supplier_memberships, supplier_invitations TO dpp_app;
GRANT SELECT, INSERT ON request_reviews TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON public_passport_resolver TO dpp_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dpp_app;

ALTER DEFAULT PRIVILEGES FOR ROLE dpp_migrator IN SCHEMA public REVOKE ALL ON TABLES FROM dpp_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dpp_migrator IN SCHEMA public REVOKE ALL ON SEQUENCES FROM dpp_app;

CREATE OR REPLACE FUNCTION prevent_historical_record_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'historical records are immutable';
  END IF;
  IF TG_TABLE_NAME <> 'passport_versions' THEN
    RAISE EXCEPTION 'historical records are immutable';
  END IF;
  IF NEW.public_snapshot IS DISTINCT FROM OLD.public_snapshot
     OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256
     OR NEW.passport_id IS DISTINCT FROM OLD.passport_id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'passport snapshot content is immutable';
  END IF;
  IF OLD.approved_at IS NOT NULL AND
     (NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.approved_by IS DISTINCT FROM OLD.approved_by) THEN
    RAISE EXCEPTION 'passport approval is immutable';
  END IF;
  IF OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'passport publication timestamp is immutable';
  END IF;
  IF OLD.unpublished_at IS NOT NULL AND NEW.unpublished_at IS DISTINCT FROM OLD.unpublished_at THEN
    RAISE EXCEPTION 'passport withdrawal timestamp is immutable';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
