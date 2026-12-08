import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, numberId, uuid } from '../http.js';
import { mailboxReference, readSource } from '../mail/store.js';

const operations = ['mail_read', 'mail_reply', 'mail_assign', 'department_tasks', 'mail_material', 'department_channels', 'task_create'] as const;
type Operation = typeof operations[number];
type Scope = { operation: Operation; group_id: string | null; department_id: string | null };
type Manager = { id: string; director: boolean; scopes: Scope[] };
type Employee = { id: string; department_id: string | null; staff_role: string | null };
const readScope = 'SELECT operation, group_id, department_id FROM permission_delegation WHERE user_id = $1 AND revoked_at IS NULL';

function parseOperation(input: unknown): Operation {
  if (!operations.includes(input as Operation)) throw new BadRequestException('Выберите операцию');
  return input as Operation;
}

async function manager(id: string, client?: PoolClient): Promise<Manager> {
  const sql = client ?? db;
  if (client) await client.query('SELECT pg_advisory_xact_lock(840093)');
  const { rows: [actor] } = await sql.query<{ permission_director: boolean }>(
    'SELECT permission_director FROM app_user WHERE id = $1 AND active AND NOT technician' + (client ? ' FOR SHARE' : ''), [id]
  );
  if (!actor) throw new ForbiddenException();
  const scopes = actor.permission_director ? [] : (await sql.query<Scope>(readScope, [id])).rows;
  if (!actor.permission_director && !scopes.length) throw new ForbiddenException();
  return { id, director: actor.permission_director, scopes };
}

function requireScope(actor: Manager, operation: Operation, group: string | null, department: string | null) {
  if (!actor.director && !actor.scopes.some(scope => scope.operation === operation &&
    scope.group_id === group && scope.department_id === department)) throw new ForbiddenException();
}

async function recipient(actor: Manager, id: string, client: PoolClient) {
  if (id === actor.id) throw new ForbiddenException();
  const { rows: [target] } = await client.query<Employee>(
    `SELECT id, department_id, staff_role FROM app_user WHERE id = $1 AND active
     AND NOT technician AND NOT permission_director FOR SHARE`, [id]
  );
  if (!target) throw new ForbiddenException();
  return target;
}

@Controller('api/v1/permissions')
export class PermissionsController {
  @Get()
  async list(@Req() request: IncomingMessage) {
    const actor = await manager((await currentUser(request)).id);
    const departments = [...new Set(actor.scopes.map(scope => scope.department_id))];
    const groups = [...new Set(actor.scopes.map(scope => scope.group_id).filter(id => id !== null))];
    const [people, units, mailboxes, grants, delegations] = await Promise.all([
      db.query(`SELECT id, display_name, email, department_id, staff_role, active FROM app_user
        WHERE NOT technician AND NOT permission_director AND id <> $1
          AND ($2 OR department_id = ANY($3::uuid[])) ORDER BY display_name, id`, [actor.id, actor.director, departments]),
      db.query(`SELECT id, name FROM department WHERE $1 OR id = ANY($2::uuid[]) ORDER BY name`, [actor.director, departments]),
      db.query(`SELECT group_id, address FROM mailbox WHERE $1 OR group_id = ANY($2::bigint[]) ORDER BY address`, [actor.director, groups]),
      db.query(`SELECT g.*, u.display_name AS recipient_name, u.active AND
          (g.operation <> 'department_tasks' OR u.staff_role IS NOT DISTINCT FROM 'head' AND u.department_id IS NOT DISTINCT FROM g.department_id)
          AND (g.operation NOT IN ('mail_reply', 'mail_assign') OR EXISTS (
            SELECT 1 FROM mailbox_access ma WHERE ma.user_id = g.user_id AND ma.group_id = g.group_id AND ma.can_read
          )) AS applicable,
          m.address AS mailbox, d.name AS department, issuer.display_name AS issuer_name
        FROM business_grant g JOIN app_user u ON u.id = g.user_id LEFT JOIN mailbox m USING (group_id)
        LEFT JOIN department d ON d.id = g.department_id LEFT JOIN app_user issuer ON issuer.id = g.granted_by
        WHERE $2 OR g.granted_by = $1 AND EXISTS (SELECT 1 FROM permission_delegation p WHERE p.user_id = $1
          AND p.revoked_at IS NULL AND p.operation = g.operation AND p.department_id = u.department_id
          AND p.group_id IS NOT DISTINCT FROM g.group_id AND (g.department_id IS NULL OR g.department_id = p.department_id))
        ORDER BY g.granted_at DESC, g.id`, [actor.id, actor.director]),
      actor.director ? db.query(`SELECT p.*, u.display_name AS recipient_name, d.name AS department, m.address AS mailbox
        FROM permission_delegation p JOIN app_user u ON u.id = p.user_id JOIN department d ON d.id = p.department_id
        LEFT JOIN mailbox m USING (group_id) ORDER BY p.granted_at DESC, p.id`) : Promise.resolve({ rows: [] })
    ]);
    return { director: actor.director, scopes: actor.scopes, people: people.rows, departments: units.rows,
      mailboxes: mailboxes.rows, grants: grants.rows, delegations: delegations.rows };
  }

  @Post('grants')
  async grant(@Req() request: IncomingMessage, @Body() input: unknown) {
    const { id } = await currentUser(request);
    const data = fields(input, ['userId', 'operation', 'groupId', 'departmentId', 'sourceId', 'attachmentIds']);
    const userId = uuid(data.userId);
    const operation = parseOperation(data.operation);
    if (operation === 'department_channels') throw new BadRequestException('Управление каналами назначается делегированием');
    const department = operation === 'department_tasks' ? uuid(data.departmentId) : null;
    const group = department === null && operation !== 'task_create' ? String(numberId(data.groupId)) : null;
    const source = operation === 'mail_material' ? uuid(data.sourceId) : null;
    if ((!department && data.departmentId !== undefined) || (!group && data.groupId !== undefined) ||
      (!source && (data.sourceId !== undefined || data.attachmentIds !== undefined))) throw new BadRequestException();
    let files: number[] = [];
    if (source) {
      const actor = await manager(id);
      if (!actor.director && !actor.scopes.some(scope => scope.operation === operation && scope.group_id === group)) {
        throw new ForbiddenException();
      }
      if (!Array.isArray(data.attachmentIds) || data.attachmentIds.length > 20) throw new BadRequestException();
      files = [...new Set(data.attachmentIds.map(numberId))].sort((a, b) => a - b);
      const ref = await mailboxReference(id, source);
      if (ref.group_id !== group) throw new NotFoundException();
      const { article } = await readSource(ref);
      if (files.some(file => !article.attachments.some(attachment => attachment.id === file))) throw new NotFoundException();
    }
    return transaction(async client => {
      const actor = await manager(id, client);
      const target = await recipient(actor, userId, client);
      requireScope(actor, operation, group, target.department_id);
      if (department && (target.department_id !== department || target.staff_role !== 'head')) throw new ForbiddenException();
      if (group && !(await client.query('SELECT 1 FROM mailbox WHERE group_id = $1', [group])).rowCount) throw new NotFoundException();
      if (source && !(await client.query(`SELECT 1 FROM mail_article a JOIN mailbox_access g USING (group_id)
        WHERE a.id = $1 AND a.group_id = $2 AND g.user_id = $3 AND g.can_read`, [source, group, id])).rowCount) {
        throw new NotFoundException();
      }
      const values = [userId, operation, group, department, source, files, id];
      const { rows: [prior] } = await client.query(`SELECT id FROM business_grant WHERE user_id = $1 AND operation = $2
        AND group_id IS NOT DISTINCT FROM $3 AND department_id IS NOT DISTINCT FROM $4 AND source_id IS NOT DISTINCT FROM $5
        AND attachment_ids = $6 AND granted_by = $7 AND revoked_at IS NULL`, values);
      if (prior) return prior;
      return (await client.query(`INSERT INTO business_grant (user_id, operation, group_id, department_id, source_id, attachment_ids, granted_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, values)).rows[0];
    });
  }

  @Post('grants/:id/revoke')
  async revokeGrant(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const { id } = await currentUser(request);
    const grantId = uuid(rawId);
    return transaction(async client => {
      const actor = await manager(id, client);
      const { rows: [grant] } = await client.query<Scope & { granted_by: string | null; recipient_department: string | null }>(
        `SELECT g.operation, g.group_id, g.department_id, g.granted_by, u.department_id AS recipient_department FROM business_grant g
         JOIN app_user u ON u.id = g.user_id WHERE g.id = $1 FOR SHARE OF u`, [grantId]
      );
      if (!grant || (!actor.director && (grant.granted_by !== id ||
        (grant.department_id && grant.department_id !== grant.recipient_department)))) throw new NotFoundException();
      requireScope(actor, grant.operation, grant.group_id, grant.recipient_department);
      await client.query('UPDATE business_grant SET revoked_by = $2, revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [grantId, id]);
      return { id: grantId };
    });
  }

  @Post('delegations')
  async delegate(@Req() request: IncomingMessage, @Body() input: unknown) {
    const { id } = await currentUser(request);
    const data = fields(input, ['userId', 'departmentId', 'operation', 'groupId']);
    const userId = uuid(data.userId);
    const department = uuid(data.departmentId);
    const operation = parseOperation(data.operation);
    if (operation === 'task_create') throw new BadRequestException('Создание поручений назначается отдельным правом');
    const group = operation === 'department_tasks' || operation === 'department_channels' ? null : String(numberId(data.groupId));
    if (!group && data.groupId !== undefined) throw new BadRequestException();
    return transaction(async client => {
      const actor = await manager(id, client);
      if (!actor.director) throw new ForbiddenException();
      await recipient(actor, userId, client);
      if (!(await client.query('SELECT 1 FROM department WHERE id = $1', [department])).rowCount ||
        (group && !(await client.query('SELECT 1 FROM mailbox WHERE group_id = $1', [group])).rowCount)) throw new NotFoundException();
      const values = [userId, operation, department, group];
      const { rows: [prior] } = await client.query(`SELECT id FROM permission_delegation WHERE user_id = $1 AND operation = $2
        AND department_id = $3 AND group_id IS NOT DISTINCT FROM $4 AND revoked_at IS NULL`, values);
      if (prior) return prior;
      return (await client.query(`INSERT INTO permission_delegation (user_id, operation, department_id, group_id, granted_by)
        VALUES ($1, $2, $3, $4, $5) RETURNING id`, [...values, id])).rows[0];
    });
  }

  @Post('delegations/:id/revoke')
  async revokeDelegation(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const { id } = await currentUser(request);
    const delegation = uuid(rawId);
    return transaction(async client => {
      if (!(await manager(id, client)).director) throw new ForbiddenException();
      const result = await client.query(`UPDATE permission_delegation SET revoked_by = COALESCE(revoked_by, $2),
        revoked_at = COALESCE(revoked_at, now()) WHERE id = $1`, [delegation, id]);
      if (!result.rowCount) throw new NotFoundException();
      return { id: delegation };
    });
  }
}
