import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

const env = new URL('../.env', import.meta.url);
const generate = () => randomBytes(32).toString('hex');
if (process.argv.includes('--integration')) {
  const file = new URL('../.env.integration', import.meta.url);
  const names = [
    'E00_ZULIP_DB', 'E00_ZULIP_MEMCACHED', 'E00_ZULIP_RABBITMQ',
    'E00_ZULIP_REDIS', 'E00_ZULIP_SECRET', 'E00_ZULIP_EMAIL',
    'E00_MAIL_PASSWORD', 'E00_WEBHOOK_SECRET', 'POSTGRES_PASS', 'POSTGRES_SUPERUSER_PASS',
    'E00_ZULIP_ADMIN_PASSWORD', 'E00_ZAMMAD_ADMIN_PASSWORD', 'E00_PERSON_A_PASSWORD',
    'E00_PERSON_B_PASSWORD', 'E00_PERSON_C_PASSWORD', 'E00_PERSON_TECH_PASSWORD', 'E00_PERSON_TEMP_PASSWORD',
    'E00_PERSON_DIRECTOR_PASSWORD'
  ];
  try {
    const data = names.map(name => name + '=Aa' + generate() + '9bB').join('\n');
    await writeFile(file, data + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Создан локальный .env.integration.');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const current = parseEnv(await readFile(file, 'utf8'));
    const missing = names.filter(name => !current[name]);
    if (missing.length) {
      await writeFile(file, '\n' + missing.map(name => name + '=Aa' + generate() + '9bB').join('\n') + '\n', { flag: 'a' });
    }
    console.log('Используется существующий .env.integration.');
  }
}
try {
  const contents = parseEnv(await readFile(env, 'utf8'));
  if (!contents.PLATFORM_DB_PASSWORD || !contents.PLATFORM_KEY) {
    throw new Error('В существующем .env отсутствуют PLATFORM_DB_PASSWORD или PLATFORM_KEY.');
  }
  console.log('Используется существующий .env.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await writeFile(env, [
    'PLATFORM_DB_PASSWORD=' + generate(),
    'PLATFORM_KEY=' + generate(),
    'PLATFORM_PORT=15173',
    'E00_ORIGIN=http://localhost:15173',
    ''
  ].join('\n'), { flag: 'wx', mode: 0o600 });
  console.log('Создан локальный .env.');
}
