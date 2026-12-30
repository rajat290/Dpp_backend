# Production deployment and infrastructure runbook

**Status:** preparation only — no provider account, domain, database, bucket, or production service has been created or modified.

**Repository branch:** `feature-/first-customer-demo`  
**Do not deploy or merge to `main` without explicit approval.**

## Current application topology

- **Web:** Next.js 15 App Router. The web process serves marketing pages, the authenticated UI, same-origin BFF routes, session cookies and public passport pages.
- **API:** NestJS 11 at `/api/v1`. Run as a separate private service; allow inbound traffic only from the web service and approved operational sources.
- **Database:** PostgreSQL. Use a managed PostgreSQL service with TLS. Keep runtime and migration credentials separate; the runtime role must not own tables, be a superuser, or have `BYPASSRLS`.
- **Evidence files:** current implementation writes to local private filesystem storage. This is not production durable storage. Before real customer uploads, implement and test a private object-storage adapter (S3-compatible), including encryption, private access, lifecycle/retention, backup/recovery and malware scanning/quarantine.
- **Email:** current provider-independent HTTPS webhook adapter requires `EMAIL_DELIVERY_URL` and `EMAIL_DELIVERY_TOKEN` in production. The receiving endpoint must send verification and recovery emails, protect the bearer token, return reliable success/failure responses, and provide delivery/bounce monitoring.
- **Public origin:** the frontend and API must use canonical HTTPS origins. Public passport URLs must point to the final HTTPS web origin.

## Provider decision required before provisioning

Choose the hosting provider(s) before creating services or writing provider-specific configuration. A sensible low-operations topology for an early pilot is:
1. Next.js web on a managed Next.js host.
2. NestJS API on a managed Node/container host with private service networking.
3. Managed PostgreSQL with automated backups and point-in-time recovery.
4. Private S3-compatible object storage.
5. HTTPS email delivery provider or a small authenticated email webhook relay.

The providers may be combined where this reduces cost and operational overhead. Do not put PostgreSQL or evidence files on an ephemeral application filesystem.

## Production environment variables

### Web service
- `NODE_ENV=production`
- `NEXT_PUBLIC_SITE_URL=https://<canonical-web-domain>`
- `APP_BASE_URL=https://<canonical-web-domain>`
- `DPP_API_URL=https://<private-or-allowlisted-api-origin>/api/v1` (server-only; never use a `NEXT_PUBLIC_` prefix)
- `EMAIL_DELIVERY_URL` and `EMAIL_DELIVERY_TOKEN` are API-service variables, not web variables.
- `CONTACT_WEBHOOK_URL` only if the public enquiry form has an approved authenticated receiver. Current contact forwarding has no authentication header; do not point it at an untrusted endpoint.

### API service
- `NODE_ENV=production`
- `API_HOST=0.0.0.0`
- `API_PORT=<provider-assigned-port>`
- `API_CORS_ORIGINS=https://<canonical-web-domain>` (exact origins only; no wildcard)
- `APP_BASE_URL=https://<canonical-web-domain>`
- `PUBLIC_PASSPORT_BASE_URL=https://<canonical-web-domain>/p`
- `DATABASE_URL=<TLS PostgreSQL runtime-role URL>`
- `MIGRATION_DATABASE_URL=<TLS PostgreSQL migration-role URL>` (migration job only; do not expose to the web service or normal API runtime)
- `EMAIL_DELIVERY_URL=https://<authenticated-email-relay-endpoint>`
- `EMAIL_DELIVERY_TOKEN=<secret-manager value>`
- `PRIVATE_FILE_ROOT` is currently local filesystem configuration only. Do not treat it as a production object-storage configuration; S3-compatible storage code must be implemented first.
- `DEV_AUTH_ENABLED=false`; do not define `DEV_AUTH_SECRET` in production.

Set TLS explicitly in the database connection URLs according to the selected provider (for example, `sslmode=require` or its stricter certificate-verification equivalent). Confirm the provider's recommended connection pooling and connection limits before setting the application pool size.

## Secret handling

- Store secrets only in the hosting provider's encrypted environment/secret manager.
- Never commit real credentials, connection strings, private keys, tokens, customer data or database dumps.
- Use distinct, least-privilege runtime and migration database users.
- Generate unique high-entropy production secrets; never reuse local development credentials.
- Restrict secret visibility to the minimum services and operators.
- Rotate credentials after exposure or staff access changes.
- Keep production, preview/staging and local environments isolated.

## Deployment order (not yet executed)

1. Confirm providers, region, domain and budget.
2. Provision isolated staging services first.
3. Create managed PostgreSQL; configure TLS, runtime/migration roles, network access, automated backups and point-in-time recovery.
4. Implement private object storage and malware quarantine before enabling uploads.
5. Configure email relay and verify registration, verification, resend and password-reset delivery end-to-end.
6. Configure web/API service networking, canonical HTTPS domains, CORS, health checks and secrets.
7. Run migrations once as the migration role; do not run schema migrations concurrently from multiple API replicas.
8. Deploy staging; run smoke, authentication, tenant-isolation, file upload/download, passport publish/resolve and restore tests.
9. Review logs, metrics, alerting, rate-limit strategy and incident/rollback procedures.
10. Complete manual browser/mobile UX review and approve a production launch window.
11. Production provisioning/deployment requires explicit user approval.

## Current blockers before a real paid pilot

- Production object-storage adapter is not implemented; local filesystem uploads are not durable across ephemeral deployments.
- Malware scanning/quarantine and retention/deletion workflows are not implemented.
- Email provider is not selected or configured; end-to-end delivery has not been exercised.
- Managed database, backup policy and restore drill are not configured.
- Shared rate-limit storage and trusted-proxy/IP configuration are still required before horizontal scaling.
- Provider-specific health checks, monitoring, alerting, log retention and rollback have not been configured.
- Manual browser and mobile-device UX review has not been performed.
- Public marketing placeholders, company identity, legal text, privacy/retention disclosures and contact routing require owner review.

## Operational acceptance checklist

- [ ] Provider, hosting region and data residency approved.
- [ ] DNS and TLS verified for canonical web and API origins.
- [ ] Staging and production isolated.
- [ ] Runtime DB user verified non-owner, non-superuser and without `BYPASSRLS`.
- [ ] Migration role credentials isolated from app runtime.
- [ ] PostgreSQL TLS and network allowlists verified.
- [ ] Automated backup and point-in-time recovery enabled; restore drill passed.
- [ ] Private object storage, encryption and access policy tested.
- [ ] Malware scan/quarantine and file retention/deletion tested.
- [ ] Email verification and recovery flows delivered and monitored.
- [ ] CORS allowlist and public passport HTTPS origin verified.
- [ ] Shared rate limiting and trusted proxy configuration tested.
- [ ] Health checks, logs, metrics and alerts tested.
- [ ] Rollback and incident response procedures documented.
- [ ] Browser/mobile UX and accessibility review completed.
- [ ] Legal, privacy, customer data processing and retention review approved.
- [ ] Explicit production launch approval recorded.
