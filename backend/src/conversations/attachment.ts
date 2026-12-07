import { BadRequestException, Injectable, PayloadTooLargeException, UnsupportedMediaTypeException,
  type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { currentUser } from '../auth/session.js';
import { chatAttachmentLimit, fields, safeAttachmentName, text } from '../http.js';

@Injectable()
export class ChatUploadGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    await currentUser(context.switchToHttp().getRequest<IncomingMessage>());
    return true;
  }
}

export type ChatAttachment = { filename: string; file: Blob };
export const chatAttachmentCount = 5;

export async function uploadPayload(input: unknown, uploads: Blob[] = []) {
  if (!uploads.length || uploads.length > chatAttachmentCount) throw new BadRequestException('Приложите от одного до пяти файлов');
  if (uploads.reduce((total, file) => total + file.size, 0) > chatAttachmentLimit) {
    throw new PayloadTooLargeException('Вложения вместе превышают 100 МиБ');
  }
  const raw = text(fields(input, ['payload']).payload, 32_000);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BadRequestException('Неверные данные сообщения'); }
  const { filename, filenames, ...message } = fields(parsed,
    ['filename', 'filenames', 'recipientId', 'recipientIds', 'replyTo', 'channelId', 'topic', 'content']);
  const names = filenames === undefined ? [filename] : filenames;
  if ((filename !== undefined && filenames !== undefined) || !Array.isArray(names) || names.length !== uploads.length) {
    throw new BadRequestException('Для каждого файла укажите одно имя');
  }
  const attachments: ChatAttachment[] = [];
  for (const [index, file] of uploads.entries()) {
    if (!file.size) throw new BadRequestException('Пустой файл отправить нельзя');
    const name = safeAttachmentName(text(names[index], 120));
    const mime = await detectAttachment(name.toLowerCase(), file);
    if (!mime) throw new UnsupportedMediaTypeException('Поддерживаются PDF, DOCX, XLSX, PPTX, TXT и MD с соответствующим содержимым');
    attachments.push({ filename: name, file: file.slice(0, file.size, mime) });
  }
  return { message, attachments };
}

const officeFormats: Record<string, { part: string; mime: string }> = {
  '.docx': { part: 'word/document.xml', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  '.xlsx': { part: 'xl/workbook.xml', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.pptx': { part: 'ppt/presentation.xml', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
};

async function detectAttachment(name: string, file: Blob) {
  if (name.endsWith('.pdf') && /^%PDF-[12]\.\d/.test((await readPart(file, 0, 8)).toString('latin1'))) return 'application/pdf';
  const extension = name.slice(name.lastIndexOf('.'));
  const office = officeFormats[extension];
  if (office && await hasOfficePart(file, office.part)) return office.mime;
  if (extension === '.txt' || extension === '.md') {
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for await (const chunk of file.stream()) {
        if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(decoder.decode(chunk, { stream: true }))) return undefined;
      }
      decoder.decode();
      return extension === '.md' ? 'text/markdown' : 'text/plain';
    } catch { /* Invalid UTF-8. */ }
  }
}

async function readPart(file: Blob, start: number, length: number) {
  return Buffer.from(await file.slice(start, start + length).arrayBuffer());
}

async function hasOfficePart(file: Blob, mainPart: string) {
  if (file.size < 22 || (await readPart(file, 0, 4)).readUInt32LE(0) !== 0x04034b50) return false;
  // Read ZIP directory names without expanding untrusted archive contents.
  const tailStart = Math.max(0, file.size - (0xffff + 22));
  const tail = await readPart(file, tailStart, file.size - tailStart);
  const footer = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (footer < 0 || footer + 22 > tail.length || footer + 22 + tail.readUInt16LE(footer + 20) !== tail.length) return false;
  if (tail.readUInt32LE(footer + 4) !== 0) return false;
  const end = tailStart + footer;
  let offset = tail.readUInt32LE(footer + 16);
  if (offset >= end || offset + tail.readUInt32LE(footer + 12) !== end) return false;
  const required = new Set(['[Content_Types].xml', mainPart]);
  let window = Buffer.alloc(0);
  let windowStart = -1;
  while (offset + 46 <= end) {
    if (offset + 46 > windowStart + window.length) {
      window = await readPart(file, offset, Math.min(64 * 1024, end - offset));
      windowStart = offset;
    }
    const cursor = offset - windowStart;
    if (window.readUInt32LE(cursor) !== 0x02014b50) return false;
    const nameLength = window.readUInt16LE(cursor + 28);
    const nameStart = cursor + 46;
    const next = offset + 46 + nameLength + window.readUInt16LE(cursor + 30) + window.readUInt16LE(cursor + 32);
    if (next > end) return false;
    const name = nameStart + nameLength <= window.length
      ? window.subarray(nameStart, nameStart + nameLength) : await readPart(file, offset + 46, nameLength);
    required.delete(name.toString('utf8'));
    offset = next;
  }
  return offset === end && required.size === 0;
}
