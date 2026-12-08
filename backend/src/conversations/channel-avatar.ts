import { BadRequestException } from '@nestjs/common';

const themes = new Set(['blue', 'teal', 'violet', 'amber', 'rose']);
const jpegPrefix = 'data:image/jpeg;base64,';
const maxBytes = 16 * 1024;
const maxSide = 128;

function smallJpeg(image: Buffer) {
  if (image.length < 6 || image.length > maxBytes || image.readUInt16BE() !== 0xffd8 ||
      image.readUInt16BE(image.length - 2) !== 0xffd9) return false;
  let hasFrame = false;
  for (let offset = 2; offset + 4 < image.length;) {
    if (image[offset] !== 0xff) return false;
    const marker = image[offset + 1];
    if (marker === 0xff) { offset++; continue; }
    const size = image.readUInt16BE(offset + 2);
    const end = offset + 2 + size;
    if (size < 2 || end > image.length - 2) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      if (size < 11 || hasFrame || image[offset + 4] !== 8) return false;
      const height = image.readUInt16BE(offset + 5);
      const width = image.readUInt16BE(offset + 7);
      if (!height || !width || height > maxSide || width > maxSide) return false;
      hasFrame = true;
    } else if (marker === 0xda) {
      return hasFrame && size >= 8 && end < image.length - 2;
    } else if ((marker < 0xe0 || marker > 0xef) && ![0xc4, 0xdb, 0xdd, 0xfe].includes(marker)) return false;
    offset = end;
  }
  return false;
}

export function channelAvatar(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') {
    if (themes.has(value)) return value;
    if (value.startsWith(jpegPrefix) && value.length <= jpegPrefix.length + Math.ceil(maxBytes / 3) * 4) {
      const encoded = value.slice(jpegPrefix.length);
      const image = Buffer.from(encoded, 'base64');
      if (image.toString('base64') === encoded && smallJpeg(image)) return value;
    }
  }
  throw new BadRequestException('Выберите цвет или загрузите JPEG до 128×128 пикселей и 16 КиБ');
}
