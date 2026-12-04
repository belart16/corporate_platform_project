import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { db } from './db.js';

@Controller('health')
export class HealthController {
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    try {
      await db.query('SELECT name FROM schema_migration LIMIT 1');
      return this.live();
    } catch {
      throw new ServiceUnavailableException('База данных недоступна');
    }
  }
}
