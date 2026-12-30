# Platform foundation — implementation notes

The PostgreSQL schema has eight ordered increments under `../db/migrations/`. Migrations `0001`–`0002` define identity/tenant foundation and core DPP entities; `0003`–`0008` add the public-only resolver, supplier memberships/invitations, runtime grants, controlled workspace provisioning, request evidence links and migration ledger. A NestJS API now implements the core tenant-scoped workflows. This is an operational local increment, not yet a production deployment.

## Identity model

`app_users` stores the stable `(issuer, subject)` pair from a trusted OIDC identity provider; the application must not accept a user ID, email verification claim or role from an unverified browser request. The provider is not configured in this repository. Production sign-in should use a managed OIDC provider, verified email, secure HTTP-only sessions and MFA for privileged roles. The application maps the verified issuer/subject to `app_users` and synchronizes the verified email/display name. It must not create a local password flow by storing provider credentials.

`platform_role` separates internal super-admin and operations identities from client members. Client permissions come from active `workspace_memberships`; an internal operations user must have an active `internal_workspace_assignments` row for the target workspace. `super_admin` is not a bypass in ordinary repository queries: support access needs a separate audited, reason-bearing grant flow before implementation.

## Tenant boundary

Customer-owned tables added in subsequent migrations must contain `workspace_id NOT NULL`, have workspace-scoped unique keys, and use composite foreign keys including `workspace_id` for links between customer records. Every API query must enforce workspace scope and object permissions. For defense in depth, the runtime DB role should not own tables and should not have `BYPASSRLS`; the migration role should be separate and unavailable to the web process.

For a scoped request, the API begins a database transaction, validates the authenticated user's workspace membership or internal assignment, then sets transaction-local context before querying:

```sql
BEGIN;
SELECT set_config('app.workspace_id', $1, true);
SELECT set_config('app.user_id', $2, true);
-- tenant-scoped queries execute in this transaction
COMMIT;
```

The `true` argument makes settings transaction-local, preventing pooled connections from retaining a previous request's tenant. Never set context from an unvalidated frontend tenant ID. Platform-level bootstrap operations need a separately controlled code path and role; they must not disable RLS in the ordinary customer request path.

## Invitation and audit handling

Generate invitations with a cryptographically secure random token, store only its SHA-256 hash in `token_hash`, send the plaintext token once, expire it, and make acceptance/revocation single-use. On acceptance, bind the invitation email to the provider-verified account and create/update the membership in one transaction. Do not log tokens. Append audit rows for workspace creation/status, invitation lifecycle, membership/role change, assignment/support access, publication, export and deletion. Keep audit metadata minimal and exclude secrets and document contents.

## Local configuration

The project contains the Next.js website/demo frontend and a separate NestJS API in `../backend/`. A project-local PostgreSQL 18 development cluster is configured under ignored `.local-postgres/`, with credentials in ignored `.env.local`; its database is `dpp_local`, and its API runtime/migration roles are separate. No production OIDC issuer, object-storage provider or email provider is configured. For production, choose those services, store secrets only in the deployment secret manager, and keep the local development token mode disabled.

## Migration operations

Migrations `0001`–`0008` have been applied to the local development database and recorded in `schema_migrations`. Apply future migrations with the dedicated migration URL using `npm run api:migrate`; never point the API runtime at the migration role. Before production, verify a fresh database and an upgrade path in staging, review the SQL against the selected PostgreSQL version, and configure encrypted backups and a restore drill.

## Core schema coverage and known gaps

The schema enforces workspace-scoped foreign keys for core domain relationships and applies row-level security to workspace-owned tables. Request submissions, document versions, passport snapshot content and audit events are protected against mutation. Public passport resolution reads a dedicated allowlisted snapshot projection. Supplier identity is global by design, while supplier relationships, memberships, contacts, requests and files are scoped to a workspace. Local document uploads use a private on-disk adapter; production object storage and malware scanning are not configured. Invitations are hashed at rest and returned once for manual delivery; email/reminder delivery is not configured.

Still required before a paid pilot: production OIDC setup and sign-in experience, production private storage and signed grants, email/jobs/outbox, customer/admin screens wired to the API, deployment secrets/TLS, backup/monitoring/retention operations, and automated tenant/permission/file/publication/QR acceptance checks. The local API build completed, migrations ran successfully in the local PostgreSQL instance, and no automated test suite was run.
