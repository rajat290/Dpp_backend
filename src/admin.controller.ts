import { Body, Controller, Delete, ForbiddenException, Get, Header, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from './auth/current-user.decorator';
import { AppPrincipal, DatabaseService } from './database/database.service';
import { parseBody, safeDatabaseError } from './common/http';
import { adminAssignmentCreateSchema, uuidParamSchema, workspacePlanUpdateSchema } from './common/schemas';

type WorkspaceRow = {
  assignmentId: string;
  workspaceId: string;
  assignedAt: string;
  displayName: string;
  legalName: string;
  countryCode: string | null;
  industry: string | null;
  status: string;
  products: number;
  suppliers: number;
  materials: number;
  documents: number;
  openRequests: number;
  expiringDocuments: number;
  publishedPassports: number;
  draftPassports: number;
  traceabilityGaps: number;
};

function requireInternal(user: AppPrincipal) {
  if (user.platformRole !== 'super_admin' && user.platformRole !== 'operations_admin') {
    throw new ForbiddenException({ code: 'PLATFORM_ADMIN_REQUIRED', message: 'An internal operations account is required.' });
  }
}

function requireSuperAdmin(user: AppPrincipal) {
  if (user.platformRole !== 'super_admin') {
    throw new ForbiddenException({ code: 'SUPER_ADMIN_REQUIRED', message: 'Only a platform super administrator can manage workspace subscription plans and internal assignments.' });
  }
}

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Spreadsheet programs may evaluate formula-leading CSV cells even when quoted.
  const first = raw.trimStart().charAt(0);
  const text = first !== '' && '=+-@'.includes(first) ? "'" + raw : raw;
  return '"' + text.replace(/"/g, '""') + '"';
}

@Controller('platform/admin')
export class AdminController {
  constructor(private readonly db: DatabaseService) {}

  private async assignedWorkspaceRows(user: AppPrincipal): Promise<{ workspaces: WorkspaceRow[]; activity: Record<string, unknown>[] }> {
    requireInternal(user);
    return this.db.withUser(user, async (client) => {
      const assignments = await client.query<{ id: string; workspace_id: string; assigned_at: Date }>(
        'SELECT id,workspace_id,assigned_at FROM internal_workspace_assignments WHERE user_id=$1 AND revoked_at IS NULL ORDER BY assigned_at DESC',
        [user.id],
      );
      const workspaces: WorkspaceRow[] = [];
      const activity: Record<string, unknown>[] = [];
      for (const assignment of assignments.rows) {
        await client.query("SELECT set_config('app.workspace_id',$1,true)", [assignment.workspace_id]);
        const result = await client.query(
          `SELECT w.id AS "workspaceId",w.status,o.legal_name AS "legalName",o.display_name AS "displayName",
            o.country_code AS "countryCode",o.industry,
            (SELECT count(*)::int FROM products p WHERE p.workspace_id=w.id AND p.archived_at IS NULL) AS products,
            (SELECT count(*)::int FROM supplier_relationships s WHERE s.workspace_id=w.id AND s.archived_at IS NULL) AS suppliers,
            (SELECT count(*)::int FROM materials m WHERE m.workspace_id=w.id AND m.archived_at IS NULL) AS materials,
            (SELECT count(*)::int FROM documents d WHERE d.workspace_id=w.id AND d.archived_at IS NULL) AS documents,
            (SELECT count(*)::int FROM data_requests r WHERE r.workspace_id=w.id AND r.status IN ('draft','sent','in_progress','submitted','under_review','needs_clarification')) AS "openRequests",
            (SELECT count(*)::int FROM documents d WHERE d.workspace_id=w.id AND d.archived_at IS NULL AND d.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+90 AND d.status NOT IN ('expired','superseded','rejected')) AS "expiringDocuments",
            (SELECT count(*)::int FROM passports p WHERE p.workspace_id=w.id AND p.status='published') AS "publishedPassports",
            (SELECT count(*)::int FROM passports p WHERE p.workspace_id=w.id AND p.status IN ('draft','awaiting_approval')) AS "draftPassports",
            (SELECT count(*)::int FROM products p WHERE p.workspace_id=w.id AND p.archived_at IS NULL AND
              (NOT EXISTS(SELECT 1 FROM product_components pc WHERE pc.workspace_id=p.workspace_id AND pc.product_id=p.id)
               OR NOT EXISTS(SELECT 1 FROM traceability_links tl WHERE tl.workspace_id=p.workspace_id AND tl.product_id=p.id AND tl.status IN ('reviewed','evidence_supported')))) AS "traceabilityGaps"
           FROM workspaces w JOIN organizations o ON o.id=w.organization_id
           WHERE w.id=$1 AND w.archived_at IS NULL`,
          [assignment.workspace_id],
        );
        if (!result.rows[0]) continue;
        workspaces.push({
          ...result.rows[0],
          assignmentId: assignment.id,
          assignedAt: assignment.assigned_at.toISOString(),
        } as WorkspaceRow);
        const events = await client.query(
          `SELECT id,action,target_type AS "targetType",target_id AS "targetId",occurred_at AS "occurredAt"
           FROM audit_events WHERE workspace_id=$1 ORDER BY occurred_at DESC LIMIT 12`,
          [assignment.workspace_id],
        );
        activity.push(...events.rows.map((event) => ({ ...event, workspaceId: assignment.workspace_id, workspaceName: result.rows[0].displayName })));
      }
      activity.sort((a,b) => new Date(String(b.occurredAt)).getTime() - new Date(String(a.occurredAt)).getTime());
      return { workspaces, activity: activity.slice(0, 40) };
    });
  }

  @Get('overview')
  async overview(@CurrentUser() user: AppPrincipal) {
    const { workspaces, activity } = await this.assignedWorkspaceRows(user);
    const sum = (key: keyof WorkspaceRow) => workspaces.reduce((total, item) => total + Number(item[key] || 0), 0);
    return {
      workspaces,
      totals: {
        workspaces: workspaces.length,
        products: sum('products'),
        suppliers: sum('suppliers'),
        materials: sum('materials'),
        documents: sum('documents'),
        openRequests: sum('openRequests'),
        expiringDocuments: sum('expiringDocuments'),
        publishedPassports: sum('publishedPassports'),
        draftPassports: sum('draftPassports'),
        traceabilityGaps: sum('traceabilityGaps'),
      },
      recentActivity: activity,
      canAssign: user.platformRole === 'super_admin',
      definitions: {
        openRequests: 'Requests in draft, sent, in progress, submitted, under review, or needing clarification.',
        expiringDocuments: 'Non-rejected, non-superseded documents expiring within the next 90 days.',
        traceabilityGaps: 'Active products missing a material component or a reviewed/evidence-supported traceability link.',
        draftPassports: 'Passports in draft or awaiting approval.',
      },
    };
  }

  @Get('workspaces')
  async listWorkspaces(@CurrentUser() user: AppPrincipal, @Query('search') search?: string) {
    const { workspaces } = await this.assignedWorkspaceRows(user);
    const term = (search ?? '').trim().toLowerCase();
    const items = term ? workspaces.filter((item) =>
      item.displayName.toLowerCase().includes(term) || item.legalName.toLowerCase().includes(term)
      || (item.industry ?? '').toLowerCase().includes(term)) : workspaces;
    return { items, nextCursor: null };
  }

  @Get('workspaces/:workspaceId/activity')
  async workspaceActivity(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string) {
    requireInternal(user);
    const validId = parseBody(uuidParamSchema, workspaceId);
    return this.db.withUser(user, async (client) => {
      const assignment = await client.query(
        'SELECT id FROM internal_workspace_assignments WHERE workspace_id=$1 AND user_id=$2 AND revoked_at IS NULL LIMIT 1',
        [validId, user.id],
      );
      if (!assignment.rowCount) throw new ForbiddenException({ code: 'WORKSPACE_NOT_ASSIGNED', message: 'This workspace is not assigned to your operations account.' });
      const result = await client.query(
        'SELECT id,actor_user_id AS "actorUserId",action,target_type AS "targetType",target_id AS "targetId",reason,occurred_at AS "occurredAt" FROM audit_events WHERE workspace_id=$1 ORDER BY occurred_at DESC LIMIT 100',
        [validId],
      );
      return { items: result.rows };
    });
  }

  @Get('assignment-options')
  async assignmentOptions(@CurrentUser() user: AppPrincipal) {
    requireSuperAdmin(user);
    return this.db.withUser(user, async (client) => {
      const result = await client.query(
        'SELECT workspace_id AS "workspaceId",legal_name AS "legalName",display_name AS "displayName",status,assigned_users AS "assignedUsers" FROM admin_assignment_options($1)',
        [user.id],
      );
      return { items: result.rows };
    });
  }

  @Get('assignments')
  async listAssignments(@CurrentUser() user: AppPrincipal) {
    requireSuperAdmin(user);
    return this.db.withUser(user, async (client) => {
      const result = await client.query(
        'SELECT assignment_id AS "assignmentId",workspace_id AS "workspaceId",workspace_name AS "workspaceName",assigned_user_id AS "assignedUserId",assigned_email AS email,assigned_name AS "displayName",assigned_role AS "platformRole",assigned_at AS "assignedAt" FROM admin_list_workspace_assignments($1)',
        [user.id],
      );
      return { items: result.rows };
    });
  }

  @Post('assignments')
  async createAssignment(@CurrentUser() user: AppPrincipal, @Body() body: unknown) {
    requireSuperAdmin(user);
    const input = parseBody(adminAssignmentCreateSchema, body);
    return this.db.withUser(user, async (client) => {
      try {
        const result = await client.query(
          'SELECT assignment_id AS "assignmentId",assigned_user_id AS "assignedUserId",assigned_email AS email,assigned_at AS "assignedAt" FROM admin_assign_workspace_by_email($1,$2,$3)',
          [user.id, input.workspaceId, input.email.toLowerCase()],
        );
        return result.rows[0];
      } catch (error) { return safeDatabaseError(error); }
    });
  }

  @Delete('assignments/:assignmentId')
  async revokeAssignment(@CurrentUser() user: AppPrincipal, @Param('assignmentId') assignmentId: string) {
    requireSuperAdmin(user);
    const validId = parseBody(uuidParamSchema, assignmentId);
    return this.db.withUser(user, async (client) => {
      try {
        const result = await client.query(
          'SELECT assignment_id AS "assignmentId",workspace_id AS "workspaceId",assigned_user_id AS "assignedUserId",revoked_at AS "revokedAt" FROM admin_revoke_workspace_assignment($1,$2)',
          [user.id, validId],
        );
        return result.rows[0];
      } catch (error) { return safeDatabaseError(error); }
    });
  }

  @Patch('workspaces/:workspaceId/plan')
  async updateWorkspacePlan(@CurrentUser() user: AppPrincipal, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    requireSuperAdmin(user);
    const validId = parseBody(uuidParamSchema, workspaceId);
    const input = parseBody(workspacePlanUpdateSchema, body);
    return this.db.withUser(user, async (client) => {
      await client.query("SELECT set_config('app.workspace_id',$1,true)", [validId]);
      const workspace = await client.query('SELECT id FROM workspaces WHERE id=$1 AND archived_at IS NULL', [validId]);
      if (!workspace.rowCount) throw new ForbiddenException({ code: 'WORKSPACE_NOT_FOUND', message: 'The workspace does not exist or is archived.' });
      const plan = await client.query<{ name: string }>(
        'SELECT name FROM subscription_plans WHERE plan_key=$1 AND is_assignable=true',
        [input.planKey],
      );
      if (!plan.rows[0]) throw new ForbiddenException({ code: 'PLAN_NOT_ASSIGNABLE', message: 'This subscription plan cannot be assigned.' });
      const result = await client.query(
        `INSERT INTO workspace_subscriptions(workspace_id,plan_key,status,starts_at,ends_at)
         VALUES ($1,$2,'active',now(),NULL)
         ON CONFLICT (workspace_id) DO UPDATE SET plan_key=EXCLUDED.plan_key,status='active',
           starts_at=now(),ends_at=NULL,updated_at=now()
         RETURNING workspace_id AS "workspaceId",plan_key AS "planKey",status,starts_at AS "startsAt",ends_at AS "endsAt"`,
        [validId, input.planKey],
      );
      await client.query(
        `INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,reason)
         VALUES ($1,$2,'workspace.subscription.plan_changed','workspace',$1,$3)`,
        [validId, user.id, 'Assigned ' + input.planKey + ' plan by platform administrator.'],
      );
      return { ...result.rows[0], planName: plan.rows[0].name };
    });
  }

  @Get('reports/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="platform-operations-report.csv"')
  async exportReport(@CurrentUser() user: AppPrincipal) {
    const { workspaces } = await this.assignedWorkspaceRows(user);
    const columns: Array<keyof WorkspaceRow> = ['workspaceId','displayName','status','products','suppliers','materials','documents','openRequests','expiringDocuments','publishedPassports','draftPassports','traceabilityGaps'];
    const header = ['Workspace ID','Workspace','Status','Products','Suppliers','Materials','Documents','Open requests','Documents expiring in 90 days','Published passports','Draft passports','Traceability gaps'];
    return [header, ...workspaces.map((row) => columns.map((key) => row[key]))]
      .map((row) => row.map(csvCell).join(',')).join('\r\n');
  }
}
