import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { download, downloadChatFile } from '../dist/http.js';

test('download checks access after reading the file and before sending headers or bytes', async () => {
  const writes = [];
  const target = { writeHead: () => writes.push('headers'), end: bytes => writes.push(bytes.toString()) };
  const denied = new Error('Доступ отозван');
  await assert.rejects(download(new Response('Синтетический файл'), target, async () => { throw denied; }), denied);
  assert.deepEqual(writes, []);

  const file = new Response('Синтетический файл');
  await download(file, target, async () => {
    assert.equal(file.bodyUsed, true);
    assert.deepEqual(writes, []);
  });
  assert.deepEqual(writes, ['headers', 'Синтетический файл']);
});

test('chat download issues no headers when access is revoked after spooling', async () => {
  const target = new PassThrough();
  target.writeHead = () => assert.fail('Headers were sent before authorization');
  const denied = new Error('Доступ отозван');
  const file = new Response('Синтетическое вложение');
  await assert.rejects(downloadChatFile(file, target, async () => {
    assert.equal(file.bodyUsed, true);
    throw denied;
  }, 'test.txt'), denied);
});
