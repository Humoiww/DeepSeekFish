import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { FishError } from '../types.js';

export const bilibiliToolRequestId = (id: string) => createHash('sha256').update(id).digest('hex');

function rpc(action: string, body: Buffer, headers: Record<string, string>, timeout: number, signal: AbortSignal) {
  return new Promise<any>((resolve, reject) => {
    const req = request({
      socketPath: '/run/deepseekfish-capture.sock', path: '/bilibili/' + action, method: 'POST', signal,
      headers: { 'content-length': String(body.length), ...headers },
    }, res => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (part: Buffer) => {
        size += part.length;
        if (size > 64_000) res.destroy(new FishError('BILIBILI_RESPONSE_INVALID'));
        else parts.push(part);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (res.statusCode !== 200 || value.error)
            throw new FishError(typeof value.error === 'string' && /^BILIBILI_[A-Z_]+$/.test(value.error)
              ? value.error : 'BILIBILI_RESPONSE_INVALID');
          resolve(value);
        } catch (error) {
          reject(error instanceof FishError ? error : new FishError('BILIBILI_RESPONSE_INVALID'));
        }
      });
    });
    req.setTimeout(timeout, () => req.destroy());
    req.on('error', error => {
      const before = ['ENOENT', 'ECONNREFUSED', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');
      reject(new FishError(before ? 'BILIBILI_CAPTURE_UNAVAILABLE' : 'BILIBILI_CAPTURE_RESPONSE_LOST'));
    });
    req.end(body);
  });
}

export function stageBilibiliImage(requestId: string, imageId: string, image: Buffer, signal: AbortSignal) {
  return rpc('stage-image', image, {
    'content-type': 'application/octet-stream', 'x-fish-bilibili-request-id': requestId, 'x-fish-bilibili-image-id': imageId,
  }, 15_000, signal);
}

export async function callBilibiliTool(name: string, args: unknown, requestId: string, signal: AbortSignal) {
  const response = await rpc('mcp', Buffer.from(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  })), {
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-11-25', 'x-fish-bilibili-request-id': requestId,
  }, name === 'check_bilibili_dynamic' ? 5000 : 90_000, signal);
  if (response?.id !== 1 || response.jsonrpc !== '2.0' || !response.result?.structuredContent ||
    typeof response.result?.isError !== 'boolean') throw new FishError('BILIBILI_RESPONSE_INVALID');
  return { ...response.result.structuredContent, isError: response.result.isError };
}
