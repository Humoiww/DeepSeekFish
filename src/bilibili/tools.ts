import { OUTBOUND_VOICE_HINT } from '../character.js';
import { conversationAllowed, type Config } from '../config.js';
import { FishError, type Message, type ModelTool } from '../types.js';
import {imageRefHint} from '../qq/image-ref.js';

export const bilibiliImageLimit = 9;
export const bilibiliTextLimit = 1000;
export const bilibiliImageId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9-]{1,180}$/.test(value);
export const bilibiliRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function dynamicInput(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => key !== 'text' && key !== 'imageIds')) throw new FishError('BILIBILI_DRAFT_INVALID');
  const { text, imageIds } = value as { text?: unknown; imageIds?: unknown };
  if (typeof text !== 'string' || !text.trim() || text.length > bilibiliTextLimit || /[\0\r]/.test(text))
    throw new FishError('BILIBILI_TEXT_INVALID');
  if (imageIds !== undefined && (!Array.isArray(imageIds) || imageIds.length > bilibiliImageLimit ||
    !imageIds.every(bilibiliImageId) || new Set(imageIds).size !== imageIds.length))
    throw new FishError('BILIBILI_IMAGES_INVALID');
  return { text, imageIds: (imageIds ?? []) as string[] };
}

export type DynamicInput = ReturnType<typeof dynamicInput>;
export const bilibiliTools = [{
  name: 'publish_bilibili_dynamic',
  description: '用绑定的 B 站账号发布纯文字或图文动态。调用可能公开发出；按回执区分预演、平台已受理、公开可见及待人工确认或验证。结果不确定时用 requestId 查询原回执，勿重复发送。' + OUTBOUND_VOICE_HINT,
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', minLength: 1, maxLength: bilibiliTextLimit, description: '实际发布的正文，1–1000 字。' },
      imageIds: { type: 'array', maxItems: bilibiliImageLimit, uniqueItems: true,
        items: { type: 'string', pattern: '^[A-Za-z0-9-]{1,180}$' }, description: '从当前会话图库选取的配图 ID，按发布顺序填写。'+imageRefHint },
    },
    required: ['text'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, {
  name: 'check_bilibili_dynamic',
  description: '只读查询原 B 站动态请求的回执。需要 publish_bilibili_dynamic 返回的 requestId。',
  inputSchema: {
    type: 'object',
    properties: { requestId: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
    required: ['requestId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}] as const;

export const bilibiliModelTools: ModelTool[] = bilibiliTools.map(({ name, description, inputSchema }) =>
  ({ type: 'function', function: { name, description, parameters: JSON.parse(JSON.stringify(inputSchema)) } }));
export const isBilibiliTool = (name: string) => bilibiliTools.some(tool => tool.name === name);
export function bilibiliAllowed(cfg: Config | undefined, owner: string | undefined, message: Pick<Message, 'user' | 'group'>) {
  return !!cfg?.enabled && !!owner && owner === message.user && message.group === 'private:' + owner &&
    conversationAllowed(cfg, message.group);
}
