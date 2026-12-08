import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { migrate } from './db.js';
import { HealthController } from './health.js';
import { AuthController } from './auth/controller.js';
import { ConversationsController } from './conversations/controller.js';
import { ChannelManagementController } from './conversations/channel-management.js';
import { MailController, MailWebhookController } from './mail/controller.js';
import { TasksController } from './tasks/controller.js';
import { DepartmentsController } from './staff/departments.js';
import { EmployeesController } from './staff/employees.js';
import { PermissionsController } from './staff/permissions.js';
import { ContactScopeController } from './staff/directory.js';

@Module({
  controllers: [HealthController, AuthController, ConversationsController, ChannelManagementController, MailController, MailWebhookController,
    TasksController, DepartmentsController, EmployeesController, PermissionsController, ContactScopeController]
})
class AppModule {}

await migrate();
const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'], rawBody: true });
app.disable('x-powered-by');
app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
  if (request.url?.startsWith('/api/')) response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.useStaticAssets(fileURLToPath(new URL('../../frontend/dist/', import.meta.url)));
await app.listen(3000, '0.0.0.0');
