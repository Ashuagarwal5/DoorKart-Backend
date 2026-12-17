import type { Response } from 'express';

/** Standard success envelope: `{ "success": true, "data": ... }`. */
export function sendSuccess(res: Response, data: unknown, status = 200): void {
  res.status(status).json({ success: true, data });
}

/** A file download. The name is reduced to safe ASCII so it needs no header encoding. */
export function sendDownload(res: Response, file: { filename: string; contentType: string; body: Buffer }): void {
  const filename = file.filename.replace(/[^A-Za-z0-9._-]/g, '_');
  res
    .status(200)
    .set({ 'Content-Type': file.contentType, 'Content-Disposition': `attachment; filename="${filename}"`, 'Content-Length': String(file.body.length) })
    .send(file.body);
}
