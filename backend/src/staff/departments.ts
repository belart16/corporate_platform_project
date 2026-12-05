import { Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DatabaseError } from 'pg';
import { requireTechnician } from '../auth/session.js';
import { db } from '../db.js';
import { fields, text, uuid } from '../http.js';

type Department = { id: string; name: string };
const duplicateName = 'Подразделение с таким названием уже существует';
const nameFrom = (body: unknown) => text(fields(body, ['name']).name, 100).trim();

@Controller('api/v1/admin/departments')
export class DepartmentsController {
  @Get()
  async list(@Req() request: IncomingMessage) {
    await requireTechnician(request);
    const { rows } = await db.query<Department>('SELECT id, name FROM department ORDER BY name, id');
    return rows;
  }

  @Post()
  async create(@Req() request: IncomingMessage, @Body() body: unknown) {
    await requireTechnician(request);
    const { rows: [department] } = await db.query<Department>(
      'INSERT INTO department (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, name',
      [randomUUID(), nameFrom(body)]
    );
    if (!department) throw new ConflictException(duplicateName);
    return department;
  }

  @Post(':id/rename')
  async rename(@Req() request: IncomingMessage, @Param('id') id: string, @Body() body: unknown) {
    await requireTechnician(request);
    try {
      const { rows: [department] } = await db.query<Department>(
        'UPDATE department SET name = $2 WHERE id = $1 RETURNING id, name', [uuid(id), nameFrom(body)]
      );
      if (!department) throw new NotFoundException('Подразделение не найдено');
      return department;
    } catch (error) {
      if (error instanceof DatabaseError && error.constraint === 'department_name_key') {
        throw new ConflictException(duplicateName);
      }
      throw error;
    }
  }
}
