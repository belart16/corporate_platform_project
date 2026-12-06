import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { hashPassword } from '../auth/crypto.js';
import { requireTechnician } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, text, uuid } from '../http.js';
import { channelStewardEmail } from '../integrations/zulip/channel-steward.js';

const employeeFields = ['display_name', 'department_id', 'role'];
const employeeView = `SELECT u.id, u.display_name, u.email, u.department_id, u.staff_role AS role, u.active,
  CASE WHEN job.user_id IS NOT NULL AND u.active THEN CASE WHEN job.failed THEN 'prepare_failed' ELSE 'pending' END
       WHEN job.user_id IS NOT NULL THEN CASE WHEN job.failed THEN 'revoke_failed' ELSE 'revoking' END
       WHEN NOT u.active THEN 'revoked'
       WHEN z.credential <> '' THEN 'ready'
       ELSE 'not_connected' END AS chat_status
  FROM app_user u LEFT JOIN staff_chat_job job ON job.user_id = u.id
  LEFT JOIN zulip_identity z ON z.user_id = u.id WHERE NOT u.technician AND NOT u.permission_director`;

function assignment(data: Record<string, unknown>) {
  const { role } = data;
  if (role !== 'employee' && role !== 'head') throw new BadRequestException('Выберите разрешённую роль');
  return [text(data.display_name, 100).trim(), uuid(data.department_id), role] as const;
}

async function employee(id: string) {
  const { rows: [row] } = await db.query(employeeView + ' AND u.id = $1', [id]);
  if (!row) throw new NotFoundException('Сотрудник не найден');
  return row;
}

@Controller('api/v1/admin/employees')
export class EmployeesController {
  @Get()
  async list(@Req() request: IncomingMessage) {
    await requireTechnician(request);
    return (await db.query(employeeView + ' ORDER BY u.display_name, u.id')).rows;
  }

  @Post()
  async create(@Req() request: IncomingMessage, @Body() body: unknown) {
    await requireTechnician(request);
    const data = fields(body, [...employeeFields, 'email', 'password']);
    const [name, department, role] = assignment(data);
    const email = text(data.email, 254).trim().toLowerCase();
    if (email === channelStewardEmail) throw new BadRequestException('Адрес зарезервирован для управления каналами');
    const localLength = email.indexOf('@');
    if (localLength > 64 || !/^[a-z0-9][a-z0-9_+-]*(\.[a-z0-9_+-]+)*@example\.test$/.test(email)) {
      throw new BadRequestException('Укажите корректный тестовый адрес example.test');
    }
    const password = text(data.password, 256);
    if (password.length < 12) throw new BadRequestException('Начальный пароль должен содержать не менее 12 символов');
    const id = randomUUID();
    const passwordHash = await hashPassword(password);
    await transaction(async client => {
      const { rowCount } = await client.query('SELECT 1 FROM department WHERE id = $1', [department]);
      if (!rowCount) throw new NotFoundException('Подразделение не найдено');
      const created = await client.query(
        `INSERT INTO app_user (id, email, password_hash, display_name, department_id, staff_role)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (email) DO NOTHING`,
        [id, email, passwordHash, name, department, role]
      );
      if (!created.rowCount) throw new ConflictException('Сотрудник с такой почтой уже существует');
      await client.query('INSERT INTO staff_chat_job (user_id) VALUES ($1)', [id]);
    });
    return employee(id);
  }

  @Post(':id/update')
  async update(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() body: unknown) {
    await requireTechnician(request);
    const id = uuid(rawId);
    const [name, department, role] = assignment(fields(body, employeeFields));
    const result = await db.query(
      `UPDATE app_user SET display_name = $2, department_id = $3, staff_role = $4
       WHERE id = $1 AND active AND NOT technician AND NOT permission_director AND EXISTS (SELECT 1 FROM department WHERE id = $3)`,
      [id, name, department, role]
    );
    if (!result.rowCount) throw new NotFoundException('Сотрудник или подразделение недоступны');
    return employee(id);
  }

  @Post(':id/retry-chat')
  async retryChat(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    await requireTechnician(request);
    const id = uuid(rawId);
    await db.query(
      `UPDATE staff_chat_job SET failed = false, available_at = now() WHERE user_id = $1 AND failed
       AND EXISTS (SELECT 1 FROM app_user WHERE id = $1 AND NOT technician AND NOT permission_director)`, [id]
    );
    return employee(id);
  }
}
