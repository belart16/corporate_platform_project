import { PayloadTooLargeException } from '@nestjs/common';
import { createWriteStream, rm } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { attachmentTempPath, chatAttachmentLimit } from '../http.js';

const received = new WeakMap<IncomingMessage, number>();

export const chatAttachmentStorage = {
  _handleFile(request: IncomingMessage, file: { stream: Readable }, done: (error?: unknown, info?: { path: string }) => void) {
    const path = attachmentTempPath();
    const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      const total = (received.get(request) ?? 0) + chunk.length;
      if (total > chatAttachmentLimit) return callback(new PayloadTooLargeException('Вложения вместе превышают 100 МиБ'));
      received.set(request, total);
      callback(null, chunk);
    } });
    void pipeline(file.stream, bounded, createWriteStream(path, { flags: 'wx', mode: 0o600 })).then(
      () => done(null, { path }),
      error => rm(path, { force: true }, cleanupError => done(cleanupError ?? error))
    );
  },
  _removeFile(_request: IncomingMessage, file: { path: string }, done: (error: Error | null) => void) {
    rm(file.path, { force: true }, done);
  }
};
