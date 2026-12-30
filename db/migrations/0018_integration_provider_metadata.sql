-- Customer-specific tenant and provider API configuration.
BEGIN;

ALTER TABLE integration_connections
  ADD COLUMN provider_config jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(provider_config)='object');

COMMIT;
