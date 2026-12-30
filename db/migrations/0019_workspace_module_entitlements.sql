-- Workspace module catalogue and commercial entitlements.
-- Existing workspaces receive the legacy_full plan to preserve current access.
BEGIN;

CREATE TABLE module_catalog (
  module_key text PRIMARY KEY,
  label text NOT NULL,
  description text NOT NULL,
  navigation_group text NOT NULL,
  sort_order integer NOT NULL,
  always_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_plans (
  plan_key text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  is_assignable boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_plan_modules (
  plan_key text NOT NULL REFERENCES subscription_plans(plan_key) ON DELETE CASCADE,
  module_key text NOT NULL REFERENCES module_catalog(module_key) ON DELETE RESTRICT,
  PRIMARY KEY (plan_key, module_key)
);

CREATE TABLE workspace_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE RESTRICT,
  plan_key text NOT NULL REFERENCES subscription_plans(plan_key) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('trialing','active','past_due','suspended','cancelled')),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);

INSERT INTO module_catalog(module_key,label,description,navigation_group,sort_order,always_enabled) VALUES
 ('overview','Overview','Workspace activity and operational summary.','WORKSPACE',10,true),
 ('products','Products','Product records and product-level data.','WORKSPACE',20,false),
 ('suppliers','Suppliers','Supplier directory and relationships.','WORKSPACE',30,false),
 ('materials','Materials','Materials, components and composition data.','WORKSPACE',40,false),
 ('documents','Documents & evidence','Certificates, files and supporting evidence.','OPERATIONS',50,false),
 ('requests','Supplier requests','Supplier data collection and review workflows.','OPERATIONS',60,false),
 ('traceability','Traceability','Evidence-backed product, material and supplier links.','OPERATIONS',70,false),
 ('passports','Product passports','Digital product identity, passport publishing and QR access.','OPERATIONS',80,false),
 ('reports','Reports','Operational reporting and data completeness insights.','OPERATIONS',90,false),
 ('integrations','Integrations','External systems and data exchange connections.','CONNECTIVITY',100,false),
 ('settings','Workspace settings','Workspace profile and member administration.','ADMINISTRATION',110,true),
 ('security','Account security','Personal account and session security.','ADMINISTRATION',120,true)
ON CONFLICT (module_key) DO NOTHING;

INSERT INTO subscription_plans(plan_key,name,description) VALUES
 ('foundation','Foundation','Core product, supplier, material and evidence records.'),
 ('operations','Operations','Foundation plus supplier collaboration, traceability and reporting.'),
 ('enterprise','Enterprise','Operations plus passports and enterprise integrations.'),
 ('legacy_full','Legacy full access','Preserves all modules for workspaces created before modular packaging.')
ON CONFLICT (plan_key) DO NOTHING;

INSERT INTO subscription_plan_modules(plan_key,module_key)
SELECT p.plan_key,m.module_key
FROM subscription_plans p
CROSS JOIN module_catalog m
WHERE p.plan_key='legacy_full'
ON CONFLICT DO NOTHING;

INSERT INTO subscription_plan_modules(plan_key,module_key) VALUES
 ('foundation','overview'),('foundation','products'),('foundation','suppliers'),('foundation','materials'),('foundation','documents'),('foundation','settings'),('foundation','security'),
 ('operations','overview'),('operations','products'),('operations','suppliers'),('operations','materials'),('operations','documents'),('operations','requests'),('operations','traceability'),('operations','reports'),('operations','settings'),('operations','security'),
 ('enterprise','overview'),('enterprise','products'),('enterprise','suppliers'),('enterprise','materials'),('enterprise','documents'),('enterprise','requests'),('enterprise','traceability'),('enterprise','passports'),('enterprise','reports'),('enterprise','integrations'),('enterprise','settings'),('enterprise','security')
ON CONFLICT DO NOTHING;

INSERT INTO workspace_subscriptions(workspace_id,plan_key,status)
SELECT w.id,'legacy_full','active'
FROM workspaces w
WHERE w.archived_at IS NULL
ON CONFLICT (workspace_id) DO NOTHING;

ALTER TABLE workspace_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_subscriptions_tenant_isolation ON workspace_subscriptions
 USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
 WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE module_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE module_catalog FORCE ROW LEVEL SECURITY;
CREATE POLICY module_catalog_read ON module_catalog FOR SELECT USING (true);

ALTER TABLE subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY subscription_plans_read ON subscription_plans FOR SELECT USING (true);

ALTER TABLE subscription_plan_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_plan_modules FORCE ROW LEVEL SECURITY;
CREATE POLICY subscription_plan_modules_read ON subscription_plan_modules FOR SELECT USING (true);

GRANT SELECT ON module_catalog,subscription_plans,subscription_plan_modules,workspace_subscriptions TO dpp_app;
GRANT INSERT,UPDATE ON workspace_subscriptions TO dpp_app;

COMMIT;
