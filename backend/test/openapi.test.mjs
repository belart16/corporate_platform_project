import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AuthController } from '../dist/auth/controller.js';
import { ConversationsController } from '../dist/conversations/controller.js';
import { ChannelManagementController } from '../dist/conversations/channel-management.js';
import { HealthController } from '../dist/health.js';
import { MailController, MailWebhookController } from '../dist/mail/controller.js';
import { TasksController } from '../dist/tasks/controller.js';
import { DepartmentsController } from '../dist/staff/departments.js';
import { EmployeesController } from '../dist/staff/employees.js';
import { PermissionsController } from '../dist/staff/permissions.js';
import { ContactScopeController } from '../dist/staff/directory.js';

test('OpenAPI records every platform NestJS route', () => {
  const document = JSON.parse(readFileSync(new URL('../../docs/openapi.e00.json', import.meta.url), 'utf8'));
  const methods = ['get', 'post'];
  const declared = Object.entries(document.paths).flatMap(([path, operations]) =>
    Object.keys(operations).map(method => `${method} ${path}`));
  const actual = [AuthController, ConversationsController, ChannelManagementController, HealthController, MailController, MailWebhookController,
    TasksController, DepartmentsController, EmployeesController, PermissionsController, ContactScopeController]
    .flatMap(controller => {
      const base = Reflect.getMetadata('path', controller);
      return Object.getOwnPropertyNames(controller.prototype).flatMap(name => {
        const handler = controller.prototype[name];
        const method = Reflect.getMetadata('method', handler);
        const path = Reflect.getMetadata('path', handler);
        return typeof method === 'number'
          ? [`${methods[method]} /${[base, path].filter(segment => segment && segment !== '/')
            .join('/').replace(/:([a-z]+)/g, '{$1}')}`]
          : [];
      });
    });
  assert.deepEqual(declared.sort(), actual.sort());
});
