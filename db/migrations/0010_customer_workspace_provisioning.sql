-- Allow every verified, active first-party user to provision their own first workspace.
-- Workspace creation grants that actor client_admin membership; it does not grant
-- platform privileges or create an internal operations assignment.
BEGIN;

CREATE OR REPLACE FUNCTION provision_workspace(
  p_actor uuid,
  p_legal_name text,
  p_display_name text,
  p_country_code char(2),
  p_industry text,
  p_business_email text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  new_organization_id uuid := gen_random_uuid();
  new_workspace_id uuid := gen_random_uuid();
BEGIN
  IF nullif(current_setting('app.user_id', true), '')::uuid IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'actor context mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users u
    WHERE u.id = p_actor AND u.status = 'active'
      AND u.email_verified_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'verified active account required' USING ERRCODE = '42501';
  END IF;
  IF length(btrim(p_legal_name)) < 2 OR length(btrim(p_display_name)) < 2 THEN
    RAISE EXCEPTION 'invalid organization name' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.organizations(id, legal_name, display_name, country_code, industry, business_email)
  VALUES (new_organization_id, btrim(p_legal_name), btrim(p_display_name), p_country_code, p_industry, p_business_email);
  INSERT INTO public.workspaces(id, organization_id, status)
  VALUES (new_workspace_id, new_organization_id, 'onboarding');
  PERFORM set_config('app.workspace_id', new_workspace_id::text, true);
  INSERT INTO public.workspace_memberships(workspace_id, user_id, role, status, joined_at)
  VALUES (new_workspace_id, p_actor, 'client_admin', 'active', now());
  INSERT INTO public.audit_events(workspace_id, actor_user_id, action, target_type, target_id)
  VALUES (new_workspace_id, p_actor, 'workspace.created', 'workspace', new_workspace_id);
  PERFORM set_config('app.workspace_id', '', true);
  RETURN new_workspace_id;
END;
$$;
REVOKE ALL ON FUNCTION provision_workspace(uuid, text, text, char(2), text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION provision_workspace(uuid, text, text, char(2), text, text) TO dpp_app;

COMMIT;
