import { request } from 'node:http';
import { FishError } from '../types.js';

type Action = 'status' | 'start' | 'check' | 'qr' | 'publication' | 'publication-input' | 'publication-frame';

export function bilibiliAccount(action: Action, requestId?: string, stage?: string, input?: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    const imageType = action === 'qr' ? 'image/png' : action === 'publication-frame' ? 'image/jpeg' : undefined;
    const payload = input === undefined ? undefined : JSON.stringify(input);
    const req = request({
      socketPath: '/run/deepseekfish-capture.sock', path: '/bilibili/' + action, method: 'POST',
      headers: { ...(requestId ? { 'x-fish-bilibili-request-id': requestId } : {}),
        ...(stage ? { 'x-fish-bilibili-evidence-stage': stage } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}) },
    }, res => {
      const parts: Buffer[] = [];
      let length = 0;
      res.on('data', (part: Buffer) => {
        length += part.length;
        if (length > (action === 'publication-frame' ? 1_500_000 : 256_000)) res.destroy(new FishError('BILIBILI_RESPONSE_INVALID'));
        else parts.push(part);
      });
      res.on('error', reject);
      res.on('end', () => {
        const body = Buffer.concat(parts);
        try {
          if (imageType && res.statusCode === 200) {
            if (res.headers['content-type'] !== imageType) throw new FishError('BILIBILI_RESPONSE_INVALID');
            resolve(body);
            return;
          }
          const value = JSON.parse(body.toString('utf8'));
          if (res.statusCode !== 200 || imageType) {
            throw new FishError(typeof value?.error === 'string' && /^BILIBILI_[A-Z_]+$/.test(value.error)
              ? value.error : 'BILIBILI_RESPONSE_INVALID');
          }
          resolve(value);
        } catch (error) {
          reject(error instanceof FishError ? error : new FishError('BILIBILI_RESPONSE_INVALID'));
        }
      });
    });
    req.setTimeout(action === 'start' || action === 'publication-input' ? 45_000 : 30_000, () => req.destroy());
    req.on('error', () => reject(new FishError('BILIBILI_CAPTURE_UNAVAILABLE')));
    req.end(payload);
  });
}
