# Backend implementation

**Status:** code-side backend milestones are implemented and automated acceptance checks passed. Production provider configuration and operational acceptance remain open.

## Runtime shape

- NestJS 11 REST API in `backend/`, TypeScript, PostgreSQL 18 and `pg`.
- API base: `/api/v1`; local API port: `4000`.
- PostgreSQL local cluster: ignored `.local-postgres/`, loopback port `55555`, database `dpp_local`.
- The runtime role is `dpp_app` (non-superuser, non-owner, no `BYPASSRLS`); `dpp_migrator` owns schema changes. Local credentials are generated into ignored `.env.local`; production credentials must live only in the hosting provider's secret manager.
- Migrations `0001`–`0013` are part of the repository. CI verifies fresh migrations, idempotent reruns and an upgrade from schema version 12. The migration runner records applied versions in `schema_migrations`.

## Implemented API areas

| Area | Current routes / behaviour |
|---|---|
| Health and identity | `GET /healthz`, `GET /me`, bearer-token authentication |
| Workspaces | `GET/POST /workspaces`, `GET/PATCH /workspaces/:workspaceId`, members, recent activity |
| Client invitations | Create hashed expiring invitation and accept it using the invited verified email |
| Suppliers | Tenant-scoped CRUD, hashed invitation tokens, supplier-only memberships and request portal |
| Products/materials | Tenant-scoped CRUD, product components, many-to-many component/supplier links, composition validation |
| Documents | Metadata/review, versioned local private upload/download, size and file-signature allowlist |
| Data requests | Create, publish into supplier portal, response validation and immutable submission history, review decisions |
| Traceability | Tenant-scoped relationship records, provenance/review state, accepted-evidence requirement for evidence-supported links |
| Passports | Allowlisted snapshot creation, client-admin approval, publication/unpublication, public snapshot resolver |
| Identifiers | Opaque style/batch token, downloadable SVG QR, stable token redirection to the latest published version |
| Reports | Workspace overview metrics with definitions, product/request data gaps and expiring-document list |

Tenant-scoped operations run in transactions that set database context only after bearer-token verification. The service checks active membership or internal workspace assignment, then PostgreSQL RLS and composite same-workspace foreign keys provide a second boundary. Foreign-tenant records return the same not-found response as unknown IDs. Public passport resolution reads only the public snapshot projection; it does not query or serialize private product, user, or document rows.

## Local development

Start the API and project-local database from PowerShell:

```powershell
.\scripts\run-local-api.ps1
```

Run the website separately with `npm run dev` from the project root. The local API health endpoint is `http://127.0.0.1:4000/api/v1/healthz`.

Local bearer tokens are available only when `DEV_AUTH_ENABLED=true` and only outside `NODE_ENV=production`. `POST /api/v1/dev/session` accepts the email, name and `DEV_AUTH_SECRET` from ignored `.env.local`; tokens expire after 15 minutes. The `admin@local.test` identity is seeded as a local platform super-admin so a workspace can be created. Never configure this development secret in production.

For schema changes, add a numbered SQL file under `db/migrations/` and run `npm run api:migrate` from the project root while the local database is running. The migration role is separate from the API runtime role.

## Production requirements and current boundaries

The code-side implementation and automated CI acceptance are complete, but this does not mean the application is ready for real customer data or public production traffic.

- **Identity:** first-party password authentication, email verification, hashed opaque sessions, password reset/change and session revocation are implemented. The production email relay still needs provisioning and end-to-end verification.
- **Database:** PostgreSQL schema and tenant RLS are covered by CI. A managed production PostgreSQL instance, TLS, network policy, runtime/migration roles, automated backups, point-in-time recovery and a successful restore drill are not configured.
- **Evidence storage:** uploads currently use private local filesystem storage. This is not durable on ephemeral hosting and is not an object-storage adapter. Implement a private S3-compatible adapter before allowing real customer uploads. Malware scanning/quarantine, retention and deletion automation are also outstanding.
- **Email:** configure an HTTPS email relay for verification and password recovery; verify delivery, retries, bounces and monitoring.
- **Rate limiting:** current API rate limiting uses in-process memory. Configure shared storage and trusted-proxy/IP handling before running multiple API replicas.
- **Operations:** provider-specific health checks, monitoring, alerting, log retention, incident response and rollback procedures are not configured.
- **UX and legal:** manual browser/mobile accessibility and visual review, legal entity details, privacy/retention disclosures and terms require owner review.

Do not use the local filesystem for real customer evidence, do not enable production file uploads until durable private storage and scanning controls exist, and do not declare a paid pilot ready until the production checklist in [the deployment runbook](production-deployment-runbook.md) is complete.
