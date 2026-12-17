import type { Stream } from 'node:stream';
import { crc32 as nodeCrc32, inflateRawSync } from 'node:zlib';
import { expect } from 'vitest';

/** Reads a zip through its central directory, checking every file against Node's own CRC-32. */
export function unzip(body: Buffer) {
  const end = body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(0);
  const count = body.readUInt16LE(end + 10);
  let at = body.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    expect(body.readUInt32LE(at)).toBe(0x02014b50);
    const crc = body.readUInt32LE(at + 16);
    const packedSize = body.readUInt32LE(at + 20);
    const size = body.readUInt32LE(at + 24);
    const nameLength = body.readUInt16LE(at + 28);
    const local = body.readUInt32LE(at + 42);
    const name = body.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    expect(body.readUInt32LE(local)).toBe(0x04034b50);
    const dataStart = local + 30 + body.readUInt16LE(local + 26) + body.readUInt16LE(local + 28);
    const data = inflateRawSync(body.subarray(dataStart, dataStart + packedSize));
    expect(data.length).toBe(size);
    expect(nodeCrc32(data)).toBe(crc);
    files.set(name, data.toString('utf8'));
    at += 46 + nameLength + body.readUInt16LE(at + 30) + body.readUInt16LE(at + 32);
  }
  return files;
}

/** Supertest parser that keeps a binary response body as a Buffer. */
export function binary(res: Stream, done: (error: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
}
