import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, uuid } from '../http.js';

type DirectoryPerson = {
  id: string;
  display_name: string;
  email: string;
  department_name: string | null;
  staff_role: 'employee' | 'head' | null;
  chat_ready: boolean;
  director: boolean;
};

const visibleContacts = `FROM app_user actor JOIN app_user u ON u.active AND NOT u.technician
  LEFT JOIN department d ON d.id = u.department_id
  WHERE actor.id = $1 AND actor.active AND NOT actor.technician AND (
    u.id = actor.id OR actor.permission_director OR u.department_id = actor.department_id OR EXISTS (
      SELECT 1 FROM contact_department_scope s WHERE s.user_id = actor.id AND s.department_id = u.department_id
    )
  )`;

export async function contactDirectory(userId: string): Promise<DirectoryPerson[]> {
  const { rows } = await db.query<DirectoryPerson>(
    `SELECT u.id, u.display_name, u.email, d.name AS department_name, u.staff_role, u.permission_director AS director,
      EXISTS (SELECT 1 FROM zulip_identity z WHERE z.user_id = u.id AND NOT z.revoke_pending AND z.credential <> '') AS chat_ready
     ${visibleContacts} ORDER BY u.display_name, u.id`, [userId]
  );
  return rows;
}

export async function canStartDirectContact(userId: string, recipientId: string, sql: PoolClient | typeof db = db): Promise<boolean> {
  return Boolean((await sql.query(`SELECT 1 ${visibleContacts} AND u.id = $2`, [userId, recipientId])).rowCount);
}

async function scopeManager(request: IncomingMessage, sql: PoolClient | typeof db = db) {
  const actor = await currentUser(request, sql);
  if (!actor.technician && !actor.permission_director) throw new ForbiddenException();
  return actor.id;
}

async function scopeEmployee(id: string, client?: PoolClient) {
  const sql = client ?? db;
  const { rows: [employee] } = await sql.query<{ department_id: string | null }>(
    `SELECT department_id FROM app_user WHERE id = $1 AND active AND NOT technician AND NOT permission_director
     ${client ? 'FOR SHARE' : ''}`, [id]
  );
  if (!employee) throw new NotFoundException();
  return employee;
}

@Controller('api/v1/contact-scope')
export class ContactScopeController {
  @Get(':id')
  async list(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    await scopeManager(request);
    const id = uuid(rawId);
    const employee = await scopeEmployee(id);
    return (await db.query(
      `SELECT d.id, d.name, s.user_id IS NOT NULL AS visible FROM department d
       LEFT JOIN contact_department_scope s ON s.department_id = d.id AND s.user_id = $1
       WHERE d.id IS DISTINCT FROM $2 OR s.user_id IS NOT NULL ORDER BY d.name, d.id`, [id, employee.department_id]
    )).rows;
  }

  @Post(':id')
  async change(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    return transaction(async client => {
      const actorId = await scopeManager(request, client);
      const id = uuid(rawId);
      const data = fields(input, ['departmentId', 'visible']);
      const departmentId = uuid(data.departmentId);
      if (typeof data.visible !== 'boolean') throw new BadRequestException('Укажите видимость подразделения');
      await scopeEmployee(id, client);
      if (!(await client.query('SELECT 1 FROM department WHERE id = $1 FOR SHARE', [departmentId])).rowCount) {
        throw new NotFoundException();
      }
      if (data.visible) {
        await client.query(`INSERT INTO contact_department_scope (user_id, department_id, granted_by)
          VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [id, departmentId, actorId]);
      } else {
        await client.query('DELETE FROM contact_department_scope WHERE user_id = $1 AND department_id = $2', [id, departmentId]);
      }
      return { id: departmentId, visible: data.visible };
    });
  }
}
