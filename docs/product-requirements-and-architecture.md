# DPP-first Supply Chain Platform

**Product requirements and technical architecture — review draft**  
**Date:** 1 December 2026  
**Status:** Review draft. Implementation is underway at the user's request, beginning with database schema only. Provider choices and production runtime remain unconfigured.

## 1. Executive summary

Build a secure, tenant-aware platform that supports the initial paid implementation service for Indian textile and apparel exporters and buying houses. The first release helps an operator and a customer organize suppliers, products, materials, evidence, data requests and traceability; prepare a customer-approved public product passport; and issue a persistent URL/QR identifier. The software is the system of record for these workflows, not a compliance certification engine.

The recommended foundation is a **modular monolith**: Next.js/TypeScript user experiences, a NestJS REST API, PostgreSQL, private object storage and a background worker, deployed as a small number of independently scalable processes. Tenant ownership and access are enforced in the API and database query layer. Public passport responses are rendered from an immutable published snapshot, not live internal records.

## 2. Product context and outcomes

### Users and customers

- **Economic buyers:** textile/apparel exporters, manufacturers, buying houses and sourcing companies supplying international buyers.
- **Daily customer users:** client administrators and contributors who manage product and supplier data and approve publication.
- **Data providers:** supplier users responding to specifically assigned requests.
- **Service operators:** internal operations admins who deliver implementations for assigned clients.
- **Platform owners:** super admins with tightly controlled, audited platform-level access.
- **Public viewers:** unauthenticated people scanning an identifier, limited to the published passport snapshot.

### MVP outcomes

1. An operator can onboard a customer workspace and invite its client administrator.
2. An authorized customer or operator can maintain product, material, supplier and evidence records with provenance and review state.
3. A supplier can securely complete an assigned request and submit allowed evidence without seeing other suppliers or customers.
4. Reviewers can see gaps, ask for clarification, and record review decisions.
5. A customer-authorized reviewer can configure, preview, approve and publish a passport containing only intentionally selected, approved fields.
6. An authorized user can issue style-level or batch-level persistent identifiers and downloadable QR assets; scans resolve to the current public passport route.
7. Operators and customers can see actionable counts, status and recent activity without presenting an undefined “compliance score.”

### Explicitly out of MVP

Subscription billing, general-purpose workflow automation, complex visual form builder, full ESG/LCA/social audit suites, regulatory certification, item-level mass serialisation at high volume, native mobile apps, customer-facing public API, broad enterprise integrations and microservices. These remain future options; the core schema must not make them impossible.

## 3. Product principles and assumptions

- A customer workspace is the primary data boundary. A supplier is represented by a reusable organization identity plus a **tenant-scoped supplier relationship**; sharing identity does not share customer-specific records, requests, files or contacts.
- Internal users have explicit platform roles and client assignments. A super-admin support access event is recorded with actor, target tenant, reason and timestamp; sensitive support access should be time-bounded and auditable.
- Data values carry source and review state. “Uploaded,” “supplier-reported,” “reviewed,” and “independently verified” are distinct claims. Independent verification is never inferred from upload or ordinary review.
- Passport content is an explicit allowlist selected for publication. It excludes internal notes, private contact details and private documents by construction. Public claims link to approved evidence where appropriate.
- A published version is immutable. Editing creates a draft/revision and republishing creates another snapshot. Unpublishing disables public resolution while preserving history.
- Identifier scope is style/product or batch/lot initially; item serialisation is a future option. Identifiers are unique opaque values and remain resolvable if the presentation URL changes.
- Completeness is an operational measure only. Each report names the fields and relationships included in its calculation; it is not a compliance or sustainability rating.
- Regulatory schemas and claims are configurable/versioned. A passport page does not establish legal compliance. Product category, jurisdiction and current requirements require separate specialist review when needed.

## 4. Roles and authorization model

Role names are templates, not the entire permission system. The server checks both permission and scope on every request. Client roles are attached to a workspace membership; supplier portal access is scoped to one supplier relationship and its assigned requests. “Assigned record” is an explicit assignment, not a UI filter.

| Role | Scope | Main permissions |
|---|---|---|
| Platform super admin | Platform; customer data only through audited support access | Create workspaces, manage internal identities/configuration, platform statistics, assigned support access, audit review |
| Internal operations admin | Explicitly assigned workspaces | Operate supplier/product/material/document/request/traceability/passport workflows as granted; no implicit access to every customer |
| Client administrator | One workspace | Manage company profile, workspace users, suppliers, products, materials, documents, requests, approvals and reports |
| Client contributor | One workspace plus assigned records | Read workspace records as permitted; edit assigned product/supplier data; upload allowed files; respond to assigned tasks |
| Supplier user | One supplier relationship and assigned requests | Read/update own supplier fields, respond to requests, upload requested evidence, see own request status |
| Public viewer | One published identifier/version | Read the published public snapshot only; no account, search, listing or cross-tenant query |

**Authorization rules:** deny by default; validate active membership and workspace assignment from authenticated identity; never accept a frontend tenant ID as authority; use object-level checks for every referenced ID; require permission checks for writes, downloads, export, publication and support access. Supplier identities may participate in multiple customer relationships, but must explicitly authenticate into the correct relationship and can never infer another relationship exists.

## 5. Workflows and acceptance outcomes

### A. Customer workspace onboarding

Create organization/workspace → assign internal owner → create/invite client administrator → capture company details/settings → add initial suppliers/products → log setup activity. A workspace invitation is single-use, expires, and is invalidated on acceptance or revocation.

### B. Supplier onboarding and data request

Create tenant supplier relationship → choose an existing supplier identity or create one → create a request from a versioned template → specify recipients, deadline, requested fields and documents → issue expiring single-use invitation → supplier saves draft and submits → system validates required fields/files → reviewer accepts, rejects or requests clarification → each submission and review is retained. Reminder delivery is asynchronous and delivery status is visible.

### C. Product and material setup

Create product → record descriptive/specification fields → add material components with quantity/composition and units → link one or more supplier relationships per material/product role → attach evidence → calculate documented completeness → surface unresolved/unsupported facts. Composition percentages may be unknown; if entered as a complete composition they must total 100% within a documented tolerance. Units and basis are stored explicitly.

### D. Traceability mapping

Link product → component/material → supplier relationship → facility and production stage as known → attach evidence and source → set relationship confidence/review state → display missing links and evidence. Relationship states: reported, customer-provided, reviewed, evidence-supported, unknown/incomplete. “Evidence-supported” indicates an evidence relationship and reviewer decision, not independent certification.

### E. Passport publication and identifier

Choose product and schema version → select eligible fields → preview mobile/public rendering → customer approval (record actor/time/version) → publish immutable snapshot → issue unique stable identifier at selected scope → generate QR to resolver → verify anonymous response contains only snapshot allowlist. Changes require a new draft and approval; redirect/slug changes do not change identifier.

### F. Ongoing maintenance

Dashboard tracks requests, incomplete records, document expiry and draft/expired publication states → assigned operator follows up → records are updated with provenance → passport changes are reviewed and versioned → reports can be exported by authorized users. Expiry reminders and supplier reminders are queued, retryable jobs.

## 6. Screen and state specifications

All authenticated screens provide loading, empty, error, success and permission-denied states; tables support pagination, sort/filter/search and responsive layouts. Mutations show field-level validation, preserve drafts where appropriate and confirm destructive/archive actions. Public passport is mobile-first and omits authenticated navigation.

| Area / screens | Primary actions and key states |
|---|---|
| Internal: client list, create/edit client, client detail, users, settings, activity | Search/status/owner filters; workspace setup progress; assigned-client scope; invite pending/accepted/revoked; archived workspace |
| Internal: operations dashboard, tasks/activity, audit log | Counts with definitions; assigned work queue; overdue/blocked filters; sensitive access audit detail; no tenant-wide data access by dashboard shortcut |
| Customer: overview, company profile/settings, users | Operational metrics and recent activity; invite/deactivate user; role changes; empty first-run setup checklist |
| Suppliers: list, create, profile, documents, related products/materials, requests, activity | Status lifecycle; completeness definition; invite/resend/revoke; review/clarification; supplier-scoped portal entry |
| Products: list, create/edit, detail, composition, suppliers, traceability | Draft/active/archived; required field validation; components and many-to-many supplier links; missing relationship/evidence state |
| Materials: list, create/edit, detail, provenance/evidence | Composition and origin confidence; multiple suppliers; evidence state; unknown values represented explicitly |
| Documents: list, upload, detail/review, expiry, missing-evidence reports | Requested/pending/received/under review/accepted for purpose/rejected/expired/superseded; version history; private preview/download; file validation feedback |
| Data collection: templates, request create/list/detail, supplier response, review | Template version; requested field/document list; deadline; draft/submitted/under review/clarification/accepted/closed; submission history and reminders |
| Traceability: overview, product graph/detail, relationship editor, gaps | Filter by product/stage/state; relationship provenance/evidence; gaps explicitly marked; graph has accessible tabular alternative |
| Passports: list, builder, preview, approval, version history | Draft/awaiting approval/published/unpublished; eligible field allowlist; public/private preview; approval actor/time; immutable published history |
| Identifiers: list, create/bulk issue, detail/download | Style/batch scope, uniqueness conflict, active/revoked; SVG/PNG and print asset; scan aggregate controls; no personal scan tracking by default |
| Reports: completeness, onboarding, requests, missing/expiring documents, passport status, traceability gaps | Filters/date range/export; each metric definition visible; no invented compliance score; export is tenant-scoped and audited |
| Supplier portal: invitation/acceptance, own profile, request list/detail, upload, submission status | No customer-wide navigation; only requested fields and own relationship; save draft, validation and submit confirmation; clarification and resubmission states |
| Public: identifier resolver, passport, unavailable/withdrawn | Only published snapshot; not found/withdrawn/temporarily unavailable states reveal no private reason or tenant existence |

## 7. Data model

Use UUID primary keys, UTC timestamps, `created_at`, `updated_at`, nullable `archived_at` where business records need reversible removal, and explicit actor IDs for material changes. Use foreign keys, unique constraints, check constraints and migrations. Financial or measurement values use fixed precision plus unit/basis; do not use floating point for percentages/quantities. Preserve evidence/version history; avoid hard-delete for records referenced by publications or audit history.

### Entity map

```mermaid
erDiagram
  ORGANIZATION ||--|| WORKSPACE : owns
  USER ||--o{ MEMBERSHIP : has
  WORKSPACE ||--o{ MEMBERSHIP : includes
  USER ||--o{ CLIENT_ASSIGNMENT : assigned
  WORKSPACE ||--o{ CLIENT_ASSIGNMENT : grants
  SUPPLIER_IDENTITY ||--o{ SUPPLIER_RELATIONSHIP : participates
  WORKSPACE ||--o{ SUPPLIER_RELATIONSHIP : scopes
  WORKSPACE ||--o{ PRODUCT : owns
  WORKSPACE ||--o{ MATERIAL : owns
  PRODUCT ||--o{ PRODUCT_COMPONENT : contains
  MATERIAL ||--o{ PRODUCT_COMPONENT : used_as
  SUPPLIER_RELATIONSHIP ||--o{ PRODUCT_COMPONENT_SUPPLIER : provides
  PRODUCT_COMPONENT ||--o{ PRODUCT_COMPONENT_SUPPLIER : sourced_by
  SUPPLIER_RELATIONSHIP ||--o{ FACILITY : operates
  PRODUCT ||--o{ TRACEABILITY_LINK : connects
  MATERIAL ||--o{ TRACEABILITY_LINK : connects
  SUPPLIER_RELATIONSHIP ||--o{ TRACEABILITY_LINK : connects
  WORKSPACE ||--o{ DOCUMENT : owns
  DOCUMENT ||--o{ DOCUMENT_VERSION : versions
  DOCUMENT ||--o{ EVIDENCE_LINK : supports
  WORKSPACE ||--o{ DATA_REQUEST : owns
  DATA_REQUEST ||--o{ REQUEST_SUBMISSION : receives
  WORKSPACE ||--o{ PASSPORT : owns
  PRODUCT ||--o{ PASSPORT : described_by
  PASSPORT ||--o{ PASSPORT_VERSION : snapshots
  PASSPORT_VERSION ||--o{ IDENTIFIER : resolved_by
  WORKSPACE ||--o{ AUDIT_EVENT : records
```

### Core entities and integrity rules

| Entity | Key fields and relationships | Tenant / validation rules |
|---|---|---|
| Organization, Workspace | organization legal/name/contact profile; workspace id, status, settings, internal owner | Workspace is the customer security boundary; one customer organization per workspace initially; all customer-owned rows reference workspace |
| User, Membership, ClientAssignment | verified login identity; workspace membership, role/status; internal assignment and access grant | Unique active membership per user/workspace; supplier role has no client membership; internal access requires assignment or audited support grant |
| SupplierIdentity, SupplierRelationship | supplier legal/display identity; relationship fields/status/category/contacts/notes/onboarding state | Relationship is tenant-scoped and unique by workspace + supplier identity; tenant-specific documents, products, requests attach to relationship, not global identity |
| Product | workspace, name/code/style/SKU/category/description/image, manufacturer/location, specifications JSON with schema/version, status | Unique code within workspace when supplied; structured common fields plus versioned extension attributes; public visibility is never stored as a blanket product flag |
| Material, ProductComponent | workspace material name/type/composition/origin/source/review; product-material quantity, unit, basis and percent | Component belongs to same workspace as product/material; percent constrained 0–100; total check applied only where composition is declared complete |
| ProductComponentSupplier, SupplierProduct | component or product, supplier relationship, role, effective dates, source/review | Supports multiple suppliers; both endpoints must be same workspace; effective interval valid |
| Facility, ProductionStage, TraceabilityLink | supplier-linked facility; stage vocabulary; from/to entity, relationship type, source, confidence, status, dates | Same-workspace endpoint validation; no cycle restriction initially; unknown is representable; “confirmed” requires authorized reviewer plus evidence link |
| Document, DocumentVersion, EvidenceLink | metadata, classification, status; object key/checksum/mime/size/version; links to supplier/product/material/request | Workspace-scoped private object key; allowlisted MIME and size; never expose storage key; immutable versions; acceptance includes purpose, reviewer and time |
| FormTemplate, TemplateVersion, DataRequest | schema/version; recipient supplier relationship, deadline/status, requested fields, creator | Templates are platform defaults or workspace copies; requests pin a template version and explicit supplier scope |
| RequestSubmission, SubmissionAnswer | submitter, version, state, timestamps; structured validated answer and uploaded evidence references | Supplier may only access assigned request; submitted versions are immutable; correction creates a subsequent version |
| Passport, PassportVersion | product, schema version, lifecycle; immutable selected-field snapshot, approval/publication metadata, content hash | Same workspace product; publish requires permission, approved data and customer approval policy; only snapshot fields rendered publicly |
| Identifier, QRAsset, ScanAggregate | opaque public token, scope/type/target, status; generated assets; aggregate date/count | Unique token; public resolver only joins active identifier to published snapshot; store minimal aggregate analytics with retention and no IP/user-agent by default |
| Task, Notification, AuditEvent | assigned action/status/due date; delivery status; actor/action/target/reason/metadata | Workspace-scoped; audit append-only and access controlled; secrets, file contents and unnecessary personal data excluded |

**Schema choices:** PostgreSQL relational core; JSONB only for versioned product attributes, configurable form answers and passport schema/value payloads, each validated against a stored schema version. Add composite uniqueness and, where practical, composite foreign keys that include `workspace_id` so cross-tenant references fail at the database boundary as well as the service layer. Use migrations from the first deployment. Archive operational records; use an explicit deletion/retention process for personal data and files, with legal holds and publication/audit references handled deliberately.

## 8. Technical architecture

### Recommended stack

- **Web:** Next.js App Router, TypeScript, Tailwind and an accessible shared component system. Separate route groups/layouts for internal, customer, supplier and public experiences.
- **API:** NestJS modular monolith exposing versioned REST (`/api/v1`). Modules: auth/identity, tenancy/access, organizations, suppliers, catalog, documents, collection, traceability, passports/identifiers, reports, notifications, audit.
- **Persistence:** PostgreSQL with migrations and a typed data access layer. API is the authority for tenant/role filtering; PostgreSQL row-level security can be an additional defense-in-depth layer after connection/session propagation is designed and tested.
- **Files:** Private S3-compatible object storage; browser uploads use a short-lived signed upload grant issued only after API authorization, with size/type constraints and post-upload verification. Downloads use short-lived signed URLs after re-authorizing each request. Never put public passport documents in the private bucket and expose them by guessable URL.
- **Jobs:** PostgreSQL-backed queue initially or managed queue when deployment requires it; worker handles email, reminders, expiry checks, QR/bulk asset generation and exports. Jobs carry workspace context and revalidate authorization/record scope; idempotency keys and retry/dead-letter visibility are required.
- **Identity:** Managed OIDC/auth provider preferred; use secure HTTP-only, same-site cookies, CSRF protection for cookie-authenticated writes, verified email, invitation expiry/revocation and MFA for privileged users where provider supports it. Do not implement password crypto/session primitives ad hoc.
- **Operations:** Separate staging and production; secret manager, structured redacted logs, error monitoring, health checks, encrypted backups with restore drills, dependency/security updates and data retention configuration.

### Request path

Browser → Next.js experience → authenticated NestJS API → authorization context (user, role, workspace membership/assignment, supplier relationship) → tenant-filtered service/repository → PostgreSQL. File path uses API-issued signed upload/download authorization. Public resolver accepts only opaque identifier, reads active publication snapshot and allowlisted public assets. Email and expensive work are queued through transactional outbox/job worker to avoid lost side effects.

### Deployment shape

One web frontend, one API, one worker, PostgreSQL, private object storage, email provider and observability service. Start as a modular monolith and scale web/API/worker independently. Avoid service-to-service distributed transactions. Use an outbox for DB changes that must trigger email/jobs. Data residency, provider choice, recovery objectives and expected volume need confirmation before production deployment.

## 9. Tenant isolation, privacy and security controls

1. Resolve workspace from authenticated membership/assignment and route context; reject a supplied tenant ID that does not match authorized scope.
2. Every repository read/write is workspace-filtered; verify all foreign-key endpoints share the same workspace. Use opaque IDs to reduce enumeration, but never treat opacity as authorization.
3. Supplier endpoints bind to the authenticated supplier relationship and request assignment, not an arbitrary supplier ID in the body.
4. Public endpoints return a dedicated DTO generated from `PassportVersion.public_snapshot`; never serialize ORM product/document/user objects directly.
5. Public cache keys include immutable version and publication status; unpublish/revoke invalidates or expires caches. Rate-limit resolver and prevent identifier probing.
6. Private files require authorization per operation, malware scanning/quarantine where available, MIME sniffing, size limits and safe content disposition. Remove EXIF metadata from public product images where relevant.
7. Audit privileged access, role/invitation changes, publication/unpublication, document review/download where warranted, export and deletion. Audit events are append-only and protected from tenant users.
8. Validate input server-side; apply pagination caps, rate limits, CSRF controls, output encoding, secure headers, dependency scanning and generic external error messages.
9. Minimize personal data; define purpose, retention and deletion policy before production; propagate deletion to object storage and backups according to documented retention and legal holds.
10. Backups are encrypted, access limited and restore-tested. Secrets never enter source control or logs.

## 10. REST API outline

All authenticated endpoints use `/api/v1`, JSON, consistent validation and an authenticated authorization context. Workspace-scoped paths may include `/workspaces/{workspaceId}`, but the server must validate it against membership/assignment. Supplier paths are further scoped to the caller's supplier relationship. List endpoints use cursor pagination (`items`, `nextCursor`) and bounded page size; filters and sort fields are allowlisted. Mutations support idempotency for invitations, publication and bulk issuance.

| Method and route | Access | Purpose / principal validation |
|---|---|---|
| `GET /me`, `GET /workspaces` | Authenticated | Identity and only current memberships/assignments |
| `POST /workspaces`, `GET/PATCH /workspaces/{id}` | Internal create; client admin or assigned operator read/update | Create workspace; tenant-scoped profile management |
| `GET/POST /workspaces/{id}/members`, `PATCH/DELETE .../members/{userId}` | Client admin; scoped internal admin | Invite/change/revoke membership; prevent removal of last admin |
| `GET/POST /workspaces/{id}/suppliers`, `GET/PATCH .../suppliers/{id}` | Client roles or assigned internal roles | Supplier relationship, never global identity listing |
| `POST .../suppliers/{id}/invitations`, `POST /supplier-invitations/{token}/accept` | Client admin/operator; token holder | Issue/revoke expiring invitation; bind acceptance to specific relationship |
| `GET/POST /workspaces/{id}/products`, `GET/PATCH .../products/{id}` | Client roles/assigned operator | Product CRUD/archive with workspace validation |
| `GET/POST /workspaces/{id}/materials`, `GET/PATCH .../materials/{id}` | Client roles/assigned operator | Material CRUD and provenance |
| `PUT/DELETE .../products/{id}/components/{componentId}` | Client admin/contributor as permitted | Upsert/remove product-material component; same-tenant material and quantity checks |
| `POST /workspaces/{id}/documents/upload-grants`, `POST .../documents/{id}/download-grant` | Authorized uploader/reader | Issue constrained signed storage grant; reauthorize object scope and status |
| `GET/POST /workspaces/{id}/documents`, `PATCH .../documents/{id}/review` | Client roles/assigned operator | Metadata, version and review lifecycle; review reason/status validation |
| `GET/POST /workspaces/{id}/requests`, `GET/PATCH .../requests/{id}` | Client admin/operator | Create request from pinned template, assign supplier, deadline and requested items |
| `GET /supplier/requests`, `GET .../requests/{id}`, `PUT .../draft`, `POST .../submit` | Assigned supplier user | Only requests bound to caller relationship; validate requested fields/files; preserve submission versions |
| `POST .../requests/{id}/clarifications`, `POST .../requests/{id}/review` | Client reviewer/operator; supplier on assigned response | Return actionable gaps; record review actor and state transition |
| `GET/POST /workspaces/{id}/traceability-links`, `PATCH/DELETE .../{linkId}` | Client roles/assigned operator | Link supported entities; enforce same workspace, source and evidence state |
| `GET/POST /workspaces/{id}/passports`, `PATCH .../passports/{id}` | Client admin/operator per permission | Draft field selection/configuration; validate fields and sources |
| `POST .../passports/{id}/preview`, `POST .../passports/{id}/approve`, `POST .../passports/{id}/publish`, `POST .../passports/{id}/unpublish` | Preview editor; approve designated customer approver; publish authorized publisher | Snapshot, approval and audit transition; prevent publishing unapproved/private fields |
| `POST /workspaces/{id}/identifiers`, `POST .../identifiers/bulk`, `GET .../identifiers/{id}/asset` | Client admin/operator | Issue unique style/batch identifier; idempotent batch operation; download generated QR |
| `GET /p/{opaqueIdentifier}` | Public | Resolve only active identifier to currently published public snapshot; generic unavailable response |
| `GET /workspaces/{id}/reports/{reportType}`, `POST .../exports` | Client read/export permission or assigned operator | Tenant-filtered reports; export job and audit record |
| `GET /workspaces/{id}/activity`, internal `GET /admin/audit-events` | Workspace readers; audit permission | Respect tenant access; privileged audit detail restricted |

### API contracts and errors

Success list response: `{ "items": [], "nextCursor": null }`. Validation errors: `{ "error": { "code": "VALIDATION_ERROR", "message": "Check the highlighted fields.", "fields": { "name": "Required" }, "requestId": "..." } }`. Other stable codes include `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `FILE_REJECTED` and `INTERNAL_ERROR`. A cross-tenant object returns the same not-found response as an unknown ID. Never include SQL, storage keys, tokens, stack traces or another tenant's existence in an error.

## 11. Validation and lifecycle rules

- Workspace, supplier relationship, product, material and document lifecycle changes are explicit and audited. Archive is reversible for ordinary records; hard delete requires retention checks and privileged path.
- Email invitations and public identifiers use high-entropy random tokens, store only token hashes where practical, expire/revoke, and are rate-limited.
- Composition percentages are decimal values with a defined precision and basis; totals are checked only when marked complete. Quantities include unit and basis.
- Document expiry is evaluated against date and status; expired documents remain available to authorized reviewers but cannot be presented as current accepted evidence without explicit override/review.
- Requests pin form template versions. Submitted answers are immutable revisions. Clarification does not erase earlier submissions.
- Publication requires explicit field allowlist, eligible source/review state, preview and approval policy. All public data is frozen in the published version.
- Identifier uniqueness is enforced by a database unique constraint; failed bulk issuance is resumable/idempotent and reports per-record outcomes.
- Completeness definitions are versioned report rules, e.g. “product completeness v1” lists each counted field/relationship and denominator; null/unknown is not silently treated as complete.

## 12. MVP scope and sequence

### MVP release (pilot-ready)

1. Identity, invitation, session, workspace membership, internal assignments and role checks.
2. Client/workspace administration and activity/audit foundation.
3. Supplier identity/tenant relationship and restricted supplier invitation/portal.
4. Product/material records, components and multiple supplier links.
5. Private documents, version metadata, reviews and evidence links.
6. Versioned fixed-template data requests, secure supplier submissions, clarification/review.
7. Traceability links with provenance, evidence and gap view.
8. Configurable passport field selection for an initial textile/apparel profile, preview, approval, immutable publication snapshot and unpublish.
9. Style and batch identifiers, QR download and public resolver.
10. Customer and internal operational dashboards with defined counts; basic reports and audit history.

### Delivery increments

- **Increment 0 — decisions/design:** validate assumptions below; approve first pilot workflow and role matrix; choose providers and data policy.
- **Increment 1 — secure foundation:** identity, migrations, tenant access model, audit, workspace administration, shell/navigation.
- **Increment 2 — catalog and evidence:** supplier/product/material records, relationships, private files and review.
- **Increment 3 — data collection and traceability:** fixed templates, invitations, supplier portal, submissions, clarification, traceability gaps.
- **Increment 4 — publication and delivery:** passport snapshot/approval/public page, identifiers, QR assets, public privacy checks.
- **Increment 5 — pilot operations:** dashboards, reports, expiry/reminder jobs, exports, deployment runbook, restore/security review.

After these increments, later roadmap phases can add CSV import/export, configurable form builder, stronger customer self-service, task tooling, richer analytics, billing, APIs and additional industry modules.

## 13. Quality and verification plan

Before a paid pilot, acceptance must include automated tests for cross-tenant reads/writes/IDs, every role permission, supplier isolation, signed file grants, request invitation expiry/revocation, submission validation/history, publication field allowlist, unpublish/cache invalidation, identifier uniqueness/resolution and archive/delete consistency. Include API contract validation, migration-from-empty and migration-upgrade checks, accessibility/mobile review of core workflows, backup restore drill, and operational checks for email/job failures. Test records must be synthetic and clearly separate from customer data. These are acceptance requirements; no tests have been run as part of this planning document.

## 14. Decisions to confirm at architecture review

Recommended defaults are listed to make decisions concrete; they are not silently treated as user approval.

| Decision | Recommended default | Why it matters |
|---|---|---|
| First pilot's identification granularity | Style-level and batch-level; exclude item serialisation from MVP | Sets data volume, QR workflow and identifier operations |
| Supplier login model | Managed identity provider with email invitation; supplier-scoped relationship memberships | Security and account recovery burden |
| Supplier relationship reuse | Shared identity directory with explicit tenant-scoped relationship and no shared tenant data | Avoid duplicate identity while preserving customer confidentiality |
| Initial passport schema | Versioned textile/apparel profile and customer-configured public allowlist | Enables pilot while allowing requirements to evolve |
| Customer publication approval | Customer admin approval required; operator publish permission separate | Makes customer authorization explicit |
| Internal support access | Workspace assignment; exceptional super-admin access requires reason and audit event | Constrains privileged visibility |
| Data residency/provider choices | Select after expected customer/brand requirements and deployment budget are known | Affects database, storage, email and hosting selection |
| Retention and deletion periods | Define by data class and contractual/legal requirements before production | Affects personal data, documents, snapshots, logs and backups |
| Initial deployment/operating budget and scale | Confirm expected users, file volume, availability and recovery objectives | Prevents overbuilding while choosing viable services |

## 15. Risks and mitigations

| Risk | Mitigation in design |
|---|---|
| Cross-customer data leakage through an ID or file URL | Workspace scoping at service and DB layers, composite constraints, per-download authorization, automated isolation acceptance tests |
| Supplier invited by multiple clients sees another relationship | Tenant-scoped supplier relationship and request-bound authorization; no supplier-wide data portal |
| Passport implies unsupported compliance or claim | Explicit scope/provenance, field-level review, no compliance score/claim, versioned schema and specialist review for regulatory rules |
| Uploaded certificate mistaken for authenticated evidence | Separate upload/review/independent verification states and reviewer purpose |
| Public page leaks customer confidential information | Immutable public-only snapshot DTO, preview/approval, public endpoint allowlist and regression tests |
| DPP schema changes require redesign | Versioned schema and data provenance, structured core plus validated extensions |
| Manual service becomes unmaintainable | Durable workflow states, assignments, audit, reusable templates and queue-backed reminders from the start |
| Personal/document retention obligations unclear | Data inventory, configurable retention, deletion workflow, contract and legal review before production |

## 16. Repository fit and next step

The repository contains the Next.js public website/demo product frontend, a NestJS API in `backend/`, and eight PostgreSQL migrations. The core local APIs cover workspaces, invitations, suppliers, products/materials, private evidence uploads, data requests/submissions, traceability, passport snapshots/approval/publication, identifiers/QR and operational reports. Keep public routes separate from authenticated routes; the web passport route reads only the public resolver projection. The local database is configured and migrations are applied. Production identity, object storage, email/jobs, deployment operations and automated security/workflow acceptance remain open. Continue through the delivery increments in Section 12 and complete provider choices from Section 14 before a paid pilot.
