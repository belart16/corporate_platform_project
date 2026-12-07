import { BadRequestException, Injectable, PayloadTooLargeException, UnsupportedMediaTypeException,
  type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { currentUser } from '../auth/session.js';
import { attachmentLimit, fields, safeAttachmentName, text } from '../http.js';

@Injectable()
export class ChatUploadGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    await currentUser(context.switchToHttp().getRequest<IncomingMessage>());
    return true;
  }
}

export type ChatAttachment = { filename: string; mime: string; buffer: Buffer };

export function uploadPayload(input: unknown, file?: { buffer: Buffer }) {
  if (!file?.buffer.length) throw new BadRequestException('Выберите непустой файл');
  if (file.buffer.length > attachmentLimit) throw new PayloadTooLargeException('Размер файла превышает 5 МиБ');
  const raw = text(fields(input, ['payload']).payload, 32_000);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BadRequestException('Неверные данные сообщения'); }
  const { filename: supplied, ...message } = fields(parsed, ['filename', 'recipientId', 'recipientIds', 'replyTo', 'channelId', 'topic', 'content']);
  const filename = safeAttachmentName(text(supplied, 120));
  const mime = detectAttachment(filename.toLowerCase(), file.buffer);
  if (!mime) throw new UnsupportedMediaTypeException('Приложите PDF, DOCX или TXT с соответствующим содержимым');
  return { message, file: { filename, mime, buffer: file.buffer } };
}

function detectAttachment(name: string, buffer: Buffer) {
  if (name.endsWith('.pdf') && /^%PDF-[12]\.\d/.test(buffer.subarray(0, 8).toString('latin1'))) return 'application/pdf';
  if (name.endsWith('.docx') && isWordArchive(buffer)) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (name.endsWith('.txt')) {
    try {
      const contents = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (!/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(contents)) return 'text/plain';
    } catch { /* Invalid UTF-8. */ }
  }
}

function isWordArchive(buffer: Buffer) {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) return false;
  // Read ZIP directory names without expanding untrusted archive contents.
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buffer.length || end + 22 + buffer.readUInt16LE(end + 20) !== buffer.length) return false;
  if (buffer.readUInt32LE(end + 4) !== 0) return false;
  let offset = buffer.readUInt32LE(end + 16);
  if (offset >= end || offset + buffer.readUInt32LE(end + 12) !== end) return false;
  const required = new Set(['[Content_Types].xml', 'word/document.xml']);
  while (offset + 46 <= end) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) return false;
    const nameEnd = offset + 46 + buffer.readUInt16LE(offset + 28);
    const next = nameEnd + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
    if (next > end) return false;
    required.delete(buffer.toString('utf8', offset + 46, nameEnd));
    offset = next;
  }
  return offset === end && required.size === 0;
}
