import type { DynamicInput } from '../bilibili/tools.js';
import { diagnosticSafe } from '../diagnostics.js';

const resourceDomains = ['bilibili.com', 'hdslb.com', 'biliimg.com'];
const captchaHosts = new Set(['api.geetest.com', 'static.geetest.com', 'gcaptcha4.geetest.com']);
function secureUrl(raw: string) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : undefined;
  } catch { return undefined; }
}

export function isBilibiliResourceUrl(raw: string) {
  if (raw === 'about:blank') return true;
  try { if (['data:', 'blob:'].includes(new URL(raw).protocol)) return true; } catch { return false; }
  const url = secureUrl(raw);
  return !!url && resourceDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain));
}

export function isCaptchaResourceUrl(raw: string) {
  const url = secureUrl(raw);
  return !!url && captchaHosts.has(url.hostname);
}

export function isBilibiliUploadUrl(raw: string) {
  const url = secureUrl(raw);
  return !!url && (url.origin === 'https://api.bilibili.com' && url.pathname === '/x/dynamic/feed/draw/upload_bfs' ||
    url.origin === 'https://api.vc.bilibili.com' && url.pathname === '/api/v1/drawImage/upload');
}

export function sanitizeBilibiliText(value: unknown, limit = 160): string {
  if (typeof value !== 'string') return '';
  return String(diagnosticSafe(value.slice(0, 4096)))
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[链接省略]')
    .replace(/(?:["']?(?:cookie|authorization|password|api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|token|rkey|skey|csrf|sessdata|bili_jct)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, '[凭据省略]')
    .replace(/file:\/\/[^\s"'<>]+|(?<!\w)[a-z]:[\\/][^\s"'<>]+|\\\\[^\s"'<>]+|(?<![:/\w])\/[^\s"'<>]+/gi, '[路径省略]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
}

export type BilibiliUploadResult = { ok: true; imageUrl: string } | { ok: false; code: number | string; message: string };
export function parseBilibiliUploadResponse(body: unknown): BilibiliUploadResult {
  let value: any = body;
  if (typeof body === 'string') {
    if (body.length > 64_000) return { ok: false, code: 'invalid_response', message: '上传回执无效。' };
    try { value = JSON.parse(body); } catch { return { ok: false, code: 'invalid_json', message: '上传回执不是有效 JSON。' }; }
  }
  if (Number.isSafeInteger(value?.code) && value.code !== 0)
    return { ok: false, code: value.code, message: sanitizeBilibiliText(value.message ?? value.msg) || '平台拒绝图片上传。' };
  const imageUrl = value?.data?.image_url;
  // The response may label a CDN image with http; it is metadata, never a
  // request authorization. Actual browser resources still require HTTPS.
  const checkedUrl = typeof imageUrl === 'string' ? imageUrl.replace(/^http:/, 'https:') : '';
  if (value?.code === 0 && typeof imageUrl === 'string' && imageUrl.length <= 4096 && secureUrl(checkedUrl) &&
    isBilibiliResourceUrl(checkedUrl)) return { ok: true, imageUrl };
  return { ok: false, code: 'invalid_response', message: '上传回执缺少有效图片地址。' };
}

export function normalizeEditorText(text: string) {
  return text.replace(/^\u200b+/, '').replace(/\n+$/, '');
}

export function validateCreateDynamicPayload(postData: string | undefined, expected: DynamicInput): { ok: true } | { ok: false; reason: string } {
  let post: any;
  try {
    if (typeof postData !== 'string' || postData.length > 64_000) throw Error();
    post = JSON.parse(postData)?.dyn_req;
  } catch { return { ok: false, reason: 'invalid_json' }; }
  const blocks = post?.content?.contents;
  if (!Array.isArray(blocks) || !blocks.every(block => block?.type === 1 && typeof block.raw_text === 'string'))
    return { ok: false, reason: 'unexpected_content' };
  if (normalizeEditorText(blocks.map(block => block.raw_text).join('')) !== normalizeEditorText(expected.text))
    return { ok: false, reason: 'text_mismatch' };
  if (post.pics != null && !Array.isArray(post.pics) || (post.pics?.length ?? 0) !== expected.imageIds.length)
    return { ok: false, reason: 'pics_mismatch' };
  if (post.attach_card || post.topic) return { ok: false, reason: 'unexpected_attachment' };
  if (![1, 2, 4].includes(post.scene)) return { ok: false, reason: 'unexpected_scene' };
  return { ok: true };
}

/** Only dynamic draft keys may be removed; auth/session storage is never touched. */
export function isBilibiliDraftStorageKey(key: string) {
  return key.length <= 160 && !/(?:auth|cookie|token|csrf|sess|bili_jct)/i.test(key) &&
    /^(?:(?:bili|bilibili)[._:-])?(?:dyn|dynamic)(?:[._:-][a-z0-9]+)*[._:-]draft(?:[._:-][a-z0-9]+)*$/i.test(key);
}

/** A deliberately small public diagnostic contract, never a copy of CDP/provider data. */
export function sanitizeBilibiliDiagnostics(details: unknown): Record<string, unknown> {
  if (!details || typeof details !== 'object') return {};
  const source = details as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const key of ['uploadsStarted', 'uploadsConfirmed', 'domItems', 'expected']) {
    const value = source[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) out[key] = Math.min(value, 1000);
  }
  if (typeof source.clearedStaleDraft === 'boolean') out.clearedStaleDraft = source.clearedStaleDraft;
  if (typeof source.blockedReason === 'string') out.blockedReason = sanitizeBilibiliText(source.blockedReason);
  if (Array.isArray(source.uploadErrors)) out.uploadErrors = source.uploadErrors.slice(0, 9).map(error => ({
    code: Number.isSafeInteger(error?.code) ? error.code :
      ['invalid_json', 'invalid_response', 'network_failure', 'response_unavailable'].includes(error?.code) ? error.code : 'upload_failed',
    message: sanitizeBilibiliText(error?.message) || '图片上传失败。',
  }));
  return out;
}
