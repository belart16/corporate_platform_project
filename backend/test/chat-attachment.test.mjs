import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadPayload } from '../dist/conversations/attachment.js';
import { messageView, uploadChatFile } from '../dist/integrations/zulip/client.js';

const upload = async (filename, buffer) => (await uploadPayload({ payload: JSON.stringify({ filename, content: '' }) }, [new Blob([buffer])])).attachments[0];

test('attachment type uses bytes and a safe display name', async () => {
  assert.equal((await upload('Отчёт [тест].pdf', Buffer.from('%PDF-1.7\n'))).filename, 'Отчёт _тест_.pdf');
  assert.equal((await upload('Документ.txt', Buffer.from('Кириллица'))).file.type, 'text/plain');
  assert.equal((await upload('Инструкция.md', Buffer.from('# Кириллица'))).file.type, 'text/markdown');
  await assert.rejects(upload('photo.pdf', Buffer.from('%PDF-1.7', 'ascii').map(byte => byte | 0x80)), { status: 415 });
  await assert.rejects(upload('binary.txt', Buffer.from([0xff, 0x00])), { status: 415 });
  await assert.rejects(upload('page.html', Buffer.from('<p>text</p>')), { status: 415 });
  await assert.rejects(upload('empty.txt', Buffer.alloc(0)), { status: 400 });
});

test('Office formats require the respective document part and content-type entries in the ZIP directory', async () => {
  const zip = filenames => {
    const local = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const directory = Buffer.concat(filenames.map(filename => {
      const name = Buffer.from(filename);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50);
      entry.writeUInt16LE(name.length, 28);
      return Buffer.concat([entry, name]);
    }));
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(filenames.length, 8);
    end.writeUInt16LE(filenames.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(local.length, 16);
    return Buffer.concat([local, directory, end]);
  };
  assert.match((await upload('word.docx', zip(['[Content_Types].xml', 'word/document.xml']))).file.type, /wordprocessingml\.document$/);
  assert.match((await upload('table.xlsx', zip(['[Content_Types].xml', 'xl/workbook.xml']))).file.type, /spreadsheetml\.sheet$/);
  assert.match((await upload('slides.pptx', zip(['[Content_Types].xml', 'ppt/presentation.xml']))).file.type, /presentationml\.presentation$/);
  await assert.rejects(upload('table.xlsx', zip(['[Content_Types].xml', 'ppt/presentation.xml'])), { status: 415 });
  await assert.rejects(upload('excel.docx', zip(['[Content_Types].xml', 'xl/workbook.xml'])), { status: 415 });
  await assert.rejects(upload('truncated.docx', zip(['word/document.xml']).subarray(0, -1)), { status: 415 });
});

test('each attachment must have exactly one name and the whole list is validated', async () => {
  const payload = data => ({ payload: JSON.stringify(data) });
  const file = new Blob(['Текст']);
  await assert.rejects(uploadPayload(payload({ filename: 'old.txt', filenames: ['new.txt'] }), [file]), { status: 400 });
  await assert.rejects(uploadPayload(payload({ filenames: ['one.txt'] }), [file, file]), { status: 400 });
  await assert.rejects(uploadPayload(payload({ filenames: ['one.txt', 'wrong.pptx'] }), [file, file]), { status: 415 });
});

test('attachment names and indices are available while internal URLs are stripped', () => {
  const file = '/user_uploads/1/4e/token/document.txt';
  const view = messageView({ content: `Подпись\n\n[Документ.txt](${file})\n${file}` });
  assert.deepEqual(view.files, [1]);
  assert.deepEqual(view.file_names, ['Документ.txt']);
  assert.match(view.content, /^Подпись/);
  assert.ok(!JSON.stringify(view).includes('/user_uploads/'));
});

test('message presentation uses the authenticated Zulip identity and real timestamp', () => {
  const message = {
    id: 8, content: 'Сообщение', sender_id: 3, sender_full_name: 'Первый', timestamp: 1765090800,
    display_recipient: [{ id: 7, full_name: 'Второй' }]
  };
  const sent = messageView(message, 3);
  const received = messageView(message, 7);
  assert.equal(sent.is_own, true);
  assert.equal(received.is_own, false);
  assert.equal(sent.timestamp, message.timestamp);
  assert.equal(messageView({ ...message, timestamp: undefined }, 3).timestamp, null);
  assert.deepEqual(sent.conversation.other_participants, ['Второй']);
  assert.deepEqual(received.conversation.other_participants, ['Первый']);
});

test('Zulip storage uses an ASCII name and the message keeps the Unicode display name', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  let url = '/user_uploads/1/4e/token/attachment.txt';
  t.mock.method(globalThis, 'fetch', async (path, request) => {
    assert.ok(path.endsWith('/api/v1/tus'));
    assert.match(request.headers.get('Upload-Metadata'), new RegExp('^filename ' + Buffer.from('attachment.txt').toString('base64')));
    return Response.json({ url });
  });
  const credential = { email: 'person-a@example.test', key: 'test' };
  const file = await upload('Документ.txt', Buffer.from('текст'));
  assert.equal(await uploadChatFile(credential, file), '[Документ.txt](/user_uploads/1/4e/token/attachment.txt)');
  url = 'http://other.example.test/user_uploads/1/4e/token/Документ.txt';
  await assert.rejects(uploadChatFile(credential, file), { status: 503 });
});
