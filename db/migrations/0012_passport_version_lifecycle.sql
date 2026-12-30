-- Passport content snapshots remain immutable, while their one-way
-- approval/publication lifecycle fields may transition exactly once.
BEGIN;

DROP TRIGGER IF EXISTS passport_versions_immutable ON passport_versions;

CREATE OR REPLACE FUNCTION protect_passport_version_lifecycle() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.passport_id IS DISTINCT FROM OLD.passport_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.public_snapshot IS DISTINCT FROM OLD.public_snapshot
     OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'passport version content and identity are immutable';
  END IF;

  IF OLD.approved_at IS NOT NULL
     AND (NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by) THEN
    RAISE EXCEPTION 'passport approval is immutable once recorded';
  END IF;

  IF (NEW.approved_at IS NULL) <> (NEW.approved_by IS NULL) THEN
    RAISE EXCEPTION 'passport approval requires both reviewer and timestamp';
  END IF;

  IF OLD.published_at IS NOT NULL
     AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'passport publication timestamp is immutable once recorded';
  END IF;

  IF OLD.unpublished_at IS NOT NULL
     AND NEW.unpublished_at IS DISTINCT FROM OLD.unpublished_at THEN
    RAISE EXCEPTION 'passport withdrawal timestamp is immutable once recorded';
  END IF;

  IF NEW.published_at IS NOT NULL AND NEW.approved_at IS NULL THEN
    RAISE EXCEPTION 'passport version must be approved before publication';
  END IF;

  IF NEW.unpublished_at IS NOT NULL AND NEW.published_at IS NULL THEN
    RAISE EXCEPTION 'only a published passport version can be withdrawn';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER passport_versions_lifecycle_guard
  BEFORE UPDATE ON passport_versions
  FOR EACH ROW EXECUTE FUNCTION protect_passport_version_lifecycle();

CREATE TRIGGER passport_versions_no_delete
  BEFORE DELETE ON passport_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_historical_record_mutation();

COMMIT;
