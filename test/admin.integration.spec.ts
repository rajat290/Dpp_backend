import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CoreController } from '../src/core.controller';
import { AdminController } from '../src/admin.controller';
import { DatabaseService, AppPrincipal } from '../src/database/database.service';

test('internal admin operations are assignment-scoped and super-admin assignment changes are audited', {
  skip: process.env.CATALOG_INTEGRATION_TESTS !== 'true',
}, async () => {
  if (!process.env.TEST_ADMIN_DATABASE_URL) throw new Error('TEST_ADMIN_DATABASE_URL is required.');
  const adminPool = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, max: 1 });
  const db = new DatabaseService();
  const core = new CoreController(db);
  const operations = new AdminController(db);
  const suffix = randomUUID();
  const createUser = async (label: string, role: 'user' | 'operations_admin' | 'super_admin'): Promise<AppPrincipal> => {
    const id = randomUUID();
    const email = 'admin-' + label + '-' + suffix + '@example.test';
    await adminPool.query(
      'INSERT INTO app_users(id,issuer,subject,email,email_verified_at,display_name,platform_role) VALUES ($1,$2,$3,$4,now(),$5,$6)',
      [id, 'admin-integration', id, email, label, role],
    );
    return { id, issuer: 'admin-integration', subject: id, email, displayName: label, platformRole: role };
  };

  try {
    const customer = await createUser('customer', 'user');
    const superAdmin = await createUser('super', 'super_admin');
    const operator = await createUser('operator', 'operations_admin');
    const stranger = await createUser('stranger', 'operations_admin');
    const first = await core.createWorkspace(customer, {
      legalName: 'Admin Test One ' + suffix.slice(0, 8),
      displayName: '=HYPERLINK("https://example.test","click")' + suffix.slice(0, 8),
      countryCode: 'IN',
      industry: 'Textiles',
    });
    const second = await core.createWorkspace(customer, {
      legalName: 'Admin Test Two ' + suffix.slice(0, 8),
      displayName: 'Admin Test Two ' + suffix.slice(0, 8),
      countryCode: 'IN',
      industry: 'Apparel',
    });
    const third = await core.createWorkspace(customer, {
      legalName: 'Admin Test Three ' + suffix.slice(0, 8),
      displayName: 'Admin Test Three ' + suffix.slice(0, 8),
      countryCode: 'IN',
      industry: 'Electronics',
    });

    await assert.rejects(() => operations.updateWorkspacePlan(operator, first.workspaceId, { planKey: 'enterprise' }));
    await operations.updateWorkspacePlan(superAdmin, second.workspaceId, { planKey: 'foundation' });
    const plan = await operations.updateWorkspacePlan(superAdmin, first.workspaceId, { planKey: 'operations' });
    await operations.updateWorkspacePlan(superAdmin, third.workspaceId, { planKey: 'enterprise' });
    assert.equal(plan.planKey, 'operations');
    const entitlements = await core.workspaceModules(customer, first.workspaceId);
    assert.equal(entitlements.plan.key, 'operations');
    assert.equal(entitlements.modules.find((item: { key: string }) => item.key === 'traceability')?.enabled, true);
    assert.equal(entitlements.modules.find((item: { key: string }) => item.key === 'passports')?.enabled, false);

    // Validate the complete module matrix independently for all three plans.
    const expectedByPlan: Record<string, string[]> = {
      foundation: ['overview', 'products', 'suppliers', 'materials', 'documents', 'settings', 'security'],
      operations: ['overview', 'products', 'suppliers', 'materials', 'documents', 'requests', 'traceability', 'reports', 'settings', 'security'],
      enterprise: ['overview', 'products', 'suppliers', 'materials', 'documents', 'requests', 'traceability', 'passports', 'reports', 'integrations', 'settings', 'security'],
    };
    const workspaces = [
      { id: second.workspaceId, plan: 'foundation' },
      { id: first.workspaceId, plan: 'operations' },
      { id: third.workspaceId, plan: 'enterprise' },
    ];
    for (const workspace of workspaces) {
      const snapshot = await core.workspaceModules(customer, workspace.id);
      assert.equal(snapshot.plan.key, workspace.plan);
      const enabled = snapshot.modules.filter((item: { enabled: boolean }) => item.enabled).map((item: { key: string }) => item.key).sort();
      assert.deepEqual(enabled, [...expectedByPlan[workspace.plan]].sort());
      for (const moduleKey of ['overview', 'products', 'suppliers', 'materials', 'documents', 'requests', 'traceability', 'passports', 'reports', 'integrations', 'settings', 'security']) {
        const entitled = expectedByPlan[workspace.plan].includes(moduleKey);
        if (entitled) await db.assertWorkspaceModule(customer, workspace.id, moduleKey);
        else await assert.rejects(() => db.assertWorkspaceModule(customer, workspace.id, moduleKey), (error: unknown) => {
          return typeof error === 'object' && error !== null && 'getStatus' in error && typeof (error as { getStatus: () => number }).getStatus === 'function' && (error as { getStatus: () => number }).getStatus() === 403;
        }, `${workspace.plan} must deny ${moduleKey}`);
      }
    }
    // Membership in one workspace must not grant entitlement or access to another.
    await assert.rejects(() => db.assertWorkspaceModule(stranger, first.workspaceId, 'traceability'));

    const planAudit = await adminPool.query('SELECT action FROM audit_events WHERE workspace_id=$1 AND actor_user_id=$2 AND action=$3', [first.workspaceId, superAdmin.id, 'workspace.subscription.plan_changed']);
    assert.equal(planAudit.rowCount, 1);

    const created = await operations.createAssignment(superAdmin, { workspaceId: first.workspaceId, email: operator.email });
    assert.ok(created.assignmentId);
    const createdAudit = await adminPool.query('SELECT action FROM audit_events WHERE workspace_id=$1 AND actor_user_id=$2 AND action=$3', [first.workspaceId, superAdmin.id, 'admin.workspace_assignment.created']);
    assert.equal(createdAudit.rowCount, 1);
    await assert.rejects(() => operations.overview(customer));
    const operatorOverview = await operations.overview(operator);
    assert.equal(operatorOverview.workspaces.length, 1);
    assert.equal(operatorOverview.workspaces[0].workspaceId, first.workspaceId);
    assert.equal(operatorOverview.totals.workspaces, 1);

    const operatorActivity = await operations.workspaceActivity(operator, first.workspaceId);
    assert.ok(Array.isArray(operatorActivity.items));
    await assert.rejects(() => operations.workspaceActivity(operator, second.workspaceId));
    assert.equal((await operations.overview(stranger)).workspaces.length, 0);

    const assignments = await operations.listAssignments(superAdmin);
    assert.equal(assignments.items.some((item: { assignmentId: string }) => item.assignmentId === created.assignmentId), true);
    const options = await operations.assignmentOptions(superAdmin);
    assert.equal(options.items.some((item: { workspaceId: string }) => item.workspaceId === second.workspaceId), true);

    await assert.rejects(() => operations.createAssignment(operator, { workspaceId: second.workspaceId, email: stranger.email }));
    const csv = await operations.exportReport(operator);
    assert.equal(csv.includes(String.fromCharCode(13, 10)), true);
    assert.equal(csv.includes(second.workspaceId), false);
    assert.equal(csv.includes("'=HYPERLINK("), true);

    const revoked = await operations.revokeAssignment(superAdmin, created.assignmentId);
    assert.equal(revoked.assignmentId, created.assignmentId);
    const revokedAudit = await adminPool.query('SELECT action FROM audit_events WHERE workspace_id=$1 AND actor_user_id=$2 AND action=$3', [first.workspaceId, superAdmin.id, 'admin.workspace_assignment.revoked']);
    assert.equal(revokedAudit.rowCount, 1);
    assert.equal((await operations.overview(operator)).workspaces.length, 0);
  } finally {
    await db.onModuleDestroy();
    await adminPool.end();
  }
});
