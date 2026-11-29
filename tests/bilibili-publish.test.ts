import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import type { ChildProcess } from 'node:child_process';
import { BilibiliBrowser, BilibiliLogin } from '../src/capture/bilibili-login.js';
import { BilibiliMcpTools } from '../src/capture/bilibili-tools.js';
import { isBilibiliResourceUrl, isCaptchaResourceUrl, isBilibiliUploadUrl, parseBilibiliUploadResponse,
  normalizeEditorText, validateCreateDynamicPayload, sanitizeBilibiliDiagnostics, isBilibiliDraftStorageKey } from '../src/capture/bilibili-policy.js';
import { ProviderError } from '../src/diagnostics.js';
import { FishError } from '../src/types.js';
import { stageTiebaImage } from '../src/tieba/images.js';
import type { DynamicInput } from '../src/bilibili/tools.js';

const uploadUrl = 'https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs';
const legacyUploadUrl = 'https://api.vc.bilibili.com/api/v1/drawImage/upload';
const createUrl = 'https://api.bilibili.com/x/dynamic/feed/create/dyn';
const draft: DynamicInput = { text: '猫猫的日常', imageIds: ['M1'] };
const payload = (expected = draft, extra = {}) => JSON.stringify({ dyn_req: {
  content: { contents: [{ type: 1, raw_text: expected.text }] },
  pics: expected.imageIds.map(() => ({})), scene: 2, ...extra,
} });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmnnmPwAFLwKXS3qtSwAAAABJRU5ErkJggg==', 'base64');

test('Bilibili resource and upload policies keep exact HTTPS origins and captcha hosts separate', () => {
  for (const url of ['about:blank', 'data:image/png;base64,AA==', 'blob:https://t.bilibili.com/image',
    'https://www.bilibili.com/', 'https://i0.hdslb.com/image.png', 'https://i0.biliimg.com/image.png'])
    assert.equal(isBilibiliResourceUrl(url), true, url);
  for (const url of ['file:///tmp/a', 'http://t.bilibili.com/', 'https://bilibili.com.evil.test/',
    'https://user:pass@api.bilibili.com/', 'https://t.bilibili.com:8443/', 'not a URL', 'https://api.geetest.com/'])
    assert.equal(isBilibiliResourceUrl(url), false, url);
  for (const url of [uploadUrl, legacyUploadUrl + '?csrf=ignored']) assert.equal(isBilibiliUploadUrl(url), true);
  for (const url of [uploadUrl + '/extra', uploadUrl.replace('https:', 'http:'),
    uploadUrl.replace('api.bilibili.com', 'api.vc.bilibili.com'), 'https://evil.test' + new URL(uploadUrl).pathname])
    assert.equal(isBilibiliUploadUrl(url), false);
  assert.equal(isCaptchaResourceUrl('https://gcaptcha4.geetest.com/load'), true);
  for (const url of ['https://geetest.com/', 'https://api.geetest.com.evil.test/', 'https://user@api.geetest.com/'])
    assert.equal(isCaptchaResourceUrl(url), false);
});

test('Bilibili upload responses, editor normalization and dynamic payload validation give safe specific failures', () => {
  const imageUrl = 'https://i0.hdslb.com/bfs/image/test.png';
  assert.deepEqual(parseBilibiliUploadResponse(JSON.stringify({ code: 0, data: { image_url: imageUrl } })), { ok: true, imageUrl });
  assert.deepEqual(parseBilibiliUploadResponse({ code: 0, data: { image_url: imageUrl.replace('https:', 'http:') } }), { ok: true, imageUrl: imageUrl.replace('https:', 'http:') });
  assert.deepEqual(parseBilibiliUploadResponse({ code: -412, message: '上传被拒绝' }), { ok: false, code: -412, message: '上传被拒绝' });
  for (const body of ['{', null, { code: '0', data: { image_url: imageUrl } }, { code: 0 },
    { code: 0, data: { image_url: 'https://evil.test/image' } }]) assert.equal(parseBilibiliUploadResponse(body).ok, false);
  assert.equal(normalizeEditorText('\u200b\u200b猫猫\n\n'), '猫猫');
  assert.equal(normalizeEditorText('猫\n猫\n'), '猫\n猫');
  for (const scene of [1, 2, 4]) assert.deepEqual(validateCreateDynamicPayload(payload(draft, { scene }), draft), { ok: true });
  assert.deepEqual(validateCreateDynamicPayload(payload(draft, { content: { contents: [{ type: 1, raw_text: '\u200b' + draft.text + '\n' }] } }), draft), { ok: true });
  assert.deepEqual(validateCreateDynamicPayload(payload({ text: '猫猫\n', imageIds: [] }, { pics: undefined }), { text: '猫猫', imageIds: [] }), { ok: true });
  for (const [post, reason] of [
    ['{', 'invalid_json'], [undefined, 'invalid_json'],
    [payload(draft, { content: { contents: [{ type: 1, raw_text: '别的正文' }] } }), 'text_mismatch'],
    [payload(draft, { content: { contents: [{ type: 2, raw_text: draft.text }] } }), 'unexpected_content'],
    [payload(draft, { pics: [] }), 'pics_mismatch'], [payload(draft, { scene: 3 }), 'unexpected_scene'],
    [payload(draft, { attach_card: {} }), 'unexpected_attachment'], [payload(draft, { topic: { id: 1 } }), 'unexpected_attachment'],
  ] as const) assert.deepEqual(validateCreateDynamicPayload(post, draft), { ok: false, reason });
  for (const key of ['dynamic_draft', 'bili_dyn_publishing_draft_123', 'bilibili.dynamic.editor.draft']) assert.equal(isBilibiliDraftStorageKey(key), true, key);
  for (const key of ['SESSDATA', 'bili_jct', 'access_token', 'dynamic_draft_token', 'dynamic_history', 'draft', 'unrelated_dynamic_draft'])
    assert.equal(isBilibiliDraftStorageKey(key), false, key);
});

type HarnessOptions = { thumbnail?: 'blob' | 'background' | 'cdn'; chooser?: boolean; uploadCode?: number;
  networkFailure?: boolean; noUploadReply?: boolean; loading?: boolean; hiddenSpinner?: boolean; stale?: boolean; clearFails?: boolean;
  rules?: boolean; challenge?: boolean; noCreateResponse?: boolean; legacy?: boolean; badPayload?: boolean };

/** Executes the actual page expressions against a small DOM, and sends actual
 * Fetch/Network CDP events through the browser's pipe listener and allow hook. */
function browserHarness(options: HarnessOptions = {}) {
  const calls: { method: string; params: any }[] = [], decisions: { url: string; allowed: boolean }[] = [];
  const storage: Record<string, any> = { dynamic_draft: 'old text', bili_dyn_publishing_draft_123: 'old image',
    SESSDATA: 'keep-session', bili_jct: 'keep-csrf', dynamic_draft_token: 'keep-token', unrelated: 'keep' };
  Object.defineProperty(storage, 'removeItem', { enumerable: false, value: (key: string) => { delete storage[key]; } });
  const state = { text: options.stale ? '旧草稿' : '\u200b', items: [] as any[], deletes: 0, rules: false, waits: 0, inserts: 0 };
  let allow!: (url: string, event: any) => boolean;
  const event = (method: string, params: any) => pipe.onEvent?.({ method, params, sessionId: 'session' });
  const request = (url: string, networkId: string, postData?: string, method = 'POST', sessionId = 'session') => {
    const params = { requestId: 'fetch-' + networkId, networkId, request: { url, method, postData } };
    pipe.onEvent?.({ method: 'Fetch.requestPaused', params, sessionId });
    const allowed = allow(url, params); decisions.push({ url, allowed }); return allowed;
  };
  const button: any = { textContent: '发布', disabled: false, getBoundingClientRect: () => ({ x: 10, y: 10, width: 30, height: 30 }),
    contains: () => true, scrollIntoView() {}, closest: () => button };
  const makeItem = (thumbnail: string) => ({ className: options.loading ? 'item loading' : 'item', backgroundImage: thumbnail === 'background' ? 'url("blob:test")' : 'none',
    getBoundingClientRect: button.getBoundingClientRect,
    querySelector: (selector: string) => selector.includes('remove') ? { click() {
      if (!options.clearFails) state.items.shift();
    } } : selector.includes('loading') && options.loading ? {} : null,
    querySelectorAll: (selector: string) => selector.includes('loading') && options.hiddenSpinner ?
      [{ display: 'none', getBoundingClientRect: () => ({ width: 0 }) }] : selector === 'img[src]' && thumbnail !== 'background' ?
        [{ src: thumbnail === 'cdn' ? 'https://i0.biliimg.com/bfs/image/test.png' : 'blob:https://t.bilibili.com/test' }] : [],
  });
  if (options.stale) state.items.push(makeItem('blob'));
  const editor = { focus() {}, getBoundingClientRect: button.getBoundingClientRect,
    get innerText() { return state.text; }, get textContent() { return state.text; },
    set textContent(value: string) { if (!options.clearFails) state.text = value; }, dispatchEvent() {} };
  const document = {
    querySelector(selector: string): any {
      if (selector.includes('contenteditable')) return editor;
      if (selector === '.bili-pics-uploader__item') return state.items[0] ?? null;
      if (selector.includes('launcher')) return button;
      if (selector.includes('image-upload')) return { click() {} };
      if (selector.includes('uploader__add')) return { click() { if (options.chooser !== false) event('Page.fileChooserOpened', { backendNodeId: 42 }); } };
      if (selector.includes('footer button')) return state.rules ? { ...button, textContent: '确认并发送' } : null;
      if (selector.includes('content iframe')) return state.rules ? { src: 'https://t.bilibili.com/h5/dynamic/specification' } : null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.bili-pics-uploader__item') return state.items;
      if (selector.includes('geetest') && options.challenge) return [{ getBoundingClientRect: () => ({ width: 50 }) }];
      return [];
    },
    createRange: () => ({ selectNodeContents() {} }),
    execCommand(command: string) { assert.equal(command, 'delete'); state.deletes++; if (!options.clearFails) state.text = ''; },
    elementFromPoint: () => button,
  };
  const responses = new Map<string, unknown>();
  const pipe: { onEvent?: (event: any) => void; call: (method: string, params?: any) => Promise<any> } = {
    async call(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Target.createTarget') {
        pipe.onEvent?.({ method: 'Target.attachedToTarget', params: { sessionId: 'session', targetInfo: { targetId: 'page', type: 'page' } } });
        return { targetId: 'page' };
      }
      if (method === 'Runtime.evaluate') return { result: { value: runInNewContext(params.expression, {
        document, location: { origin: 'https://t.bilibili.com', href: 'https://t.bilibili.com/zh-Hans' }, localStorage: storage, URL,
        getSelection: () => ({ removeAllRanges() {}, addRange() {} }), InputEvent: class {},
        getComputedStyle: (node: any) => ({ display: node.display ?? 'block', visibility: 'visible', backgroundImage: node.backgroundImage ?? 'none' }),
      }) } };
      if (method === 'Input.insertText') { state.text = '\u200b' + params.text + '\n'; state.inserts++; }
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') { assert.equal(params.selector, '.bili-pics-uploader input[type="file"]'); return { nodeId: 43 }; }
      if (method === 'DOM.setFileInputFiles') {
        for (let i = 0; i < params.files.length; i++) {
          state.items.push(makeItem(options.thumbnail ?? 'blob'));
          const id = 'upload-' + i;
          assert.equal(request(options.legacy ? legacyUploadUrl : uploadUrl, id), true);
          responses.set(id, { code: options.uploadCode ?? 0, message: '上传被拒绝 token=secret /srv/private/file',
            data: { image_url: 'https://i0.hdslb.com/bfs/image/test.png' } });
          if (options.networkFailure) event('Network.loadingFailed', { requestId: id, errorText: 'private host detail' });
          else if (!options.noUploadReply) event('Network.loadingFinished', { requestId: id });
        }
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        if (options.rules && !state.rules) state.rules = true;
        else {
          const expected = { text: normalizeEditorText(state.text), imageIds: state.items.map(() => 'image') };
          if (request(createUrl, 'create', payload(expected, options.badPayload ? { scene: 3 } : { scene: 4 }))) {
            if (!options.noCreateResponse) {
              responses.set('create', options.challenge ? { code: -352, message: '请完成验证' } : { code: 0, data: { dyn_id_str: '987654321' } });
              event('Network.responseReceived', { requestId: 'create', response: { status: 200 } });
              event('Network.loadingFinished', { requestId: 'create' });
            }
          }
        }
      }
      if (method === 'Network.getResponseBody') return { body: JSON.stringify(responses.get(params.requestId)), base64Encoded: false };
      if (method === 'Page.captureScreenshot') return { data: png.toString('base64') };
      return {};
    },
  };
  const browser = new BilibiliBrowser({} as ChildProcess, {
    pipe: (_child, allowed) => { allow = allowed; return pipe; }, wait: async () => { state.waits++; },
  });
  return { browser, calls, state, storage, request, decisions };
}

test('browser confirms network uploads with blob or CSS thumbnails, including legacy upload and chooser fallback', async () => {
  for (const thumbnail of ['blob', 'background', 'cdn'] as const) {
    const h = browserHarness({ thumbnail, chooser: thumbnail !== 'background', legacy: thumbnail === 'background', hiddenSpinner: true });
    let submitted = 0;
    const result = await h.browser.compose(draft, ['/staged/test.png'], true, () => { submitted++; }, () => {}, false);
    assert.equal(result.status, 'accepted'); assert.equal(submitted, 1);
    assert.equal(h.request(uploadUrl, 'extra-upload'), false, 'no uploads after submit');
    assert.equal(h.request(createUrl, 'second-create', payload()), false, 'never submit twice');
    const attached = h.calls.find(call => call.method === 'DOM.setFileInputFiles')!.params;
    assert.equal(thumbnail === 'background' ? attached.nodeId : attached.backendNodeId, thumbnail === 'background' ? 43 : 42);
    assert.deepEqual(h.calls.filter(call => call.method === 'Page.setInterceptFileChooserDialog').map(call => call.params.enabled), [true, false]);
  }
  const batch = browserHarness({ thumbnail: 'background' });
  assert.equal((await batch.browser.compose({ ...draft, imageIds: ['M1', 'M2'] }, ['/staged/1.png', '/staged/2.png'], true, () => assert.fail('manual'), () => {}, true)).status, 'manual_ready');
  assert.equal(batch.state.items.length, 2);
  assert.equal(batch.request(uploadUrl, 'excess-upload'), false, 'upload allowance equals the staged file count');
});

test('upload errors fail fast, save evidence, clear the editor and never reach submission', async () => {
  for (const options of [{ uploadCode: -412 }, { networkFailure: true }]) {
    const h = browserHarness(options), evidence: string[] = [];
    await assert.rejects(h.browser.compose(draft, ['/staged/test.png'], true, () => assert.fail('must not submit'), stage => { evidence.push(stage); }, false), error => {
      assert.ok(error instanceof ProviderError); assert.equal(error.code, 'BILIBILI_IMAGE_UPLOAD_UNCONFIRMED');
      assert.equal(error.diagnostic.uploadsStarted, 1); assert.equal(error.diagnostic.uploadsConfirmed, 0);
      assert.equal((error.diagnostic.uploadErrors as any[])[0].code, options.uploadCode ?? 'network_failure');
      assert.doesNotMatch(JSON.stringify(error.diagnostic), /secret|private|\/srv/); return true;
    });
    assert.equal(h.state.text, ''); assert.equal(h.state.items.length, 0); assert.ok(h.state.deletes > 0);
    assert.ok(h.state.waits < 10, 'does not exhaust the 20-second upload poll'); assert.ok(evidence.includes('before'));
    assert.equal(h.calls.at(-1)?.params.enabled, false);
  }
});

test('upload confirmation requires a complete network receipt for local thumbnails and rejects active loading', async () => {
  for (const options of [{ noUploadReply: true, thumbnail: 'blob' as const }, { loading: true }]) {
    const h = browserHarness(options);
    await assert.rejects(h.browser.compose(draft, ['/staged/test.png'], true, () => assert.fail('unconfirmed upload'), () => {}, false), { code: 'BILIBILI_IMAGE_UPLOAD_UNCONFIRMED' });
    assert.equal(h.state.items.length, 0);
  }
  const h = browserHarness({ noUploadReply: true, thumbnail: 'cdn' });
  assert.equal((await h.browser.compose(draft, ['/staged/test.png'], true, () => {}, () => {}, true)).status, 'manual_ready');
});

test('stale native drafts are cleared and verified, without touching auth or unrelated local storage', async () => {
  const h = browserHarness({ stale: true });
  const result = await h.browser.compose(draft, ['/staged/new.png'], true, () => assert.fail('manual only'), () => {}, true);
  assert.equal(result.status, 'manual_ready'); assert.equal((result as any).clearedStaleDraft, true);
  assert.equal(h.state.deletes, 1); assert.equal(h.state.inserts, 1); assert.equal(h.state.items.length, 1);
  assert.equal(h.storage.dynamic_draft, undefined); assert.equal(h.storage.bili_dyn_publishing_draft_123, undefined);
  assert.equal(h.storage.SESSDATA, 'keep-session'); assert.equal(h.storage.bili_jct, 'keep-csrf');
  assert.equal(h.storage.dynamic_draft_token, 'keep-token'); assert.equal(h.storage.unrelated, 'keep');
  const failed = browserHarness({ stale: true, clearFails: true });
  await assert.rejects(failed.browser.compose(draft, [], true, () => assert.fail('stale'), () => {}, false), { code: 'BILIBILI_EDITOR_ALREADY_HAS_DRAFT' });
  assert.equal(failed.state.inserts, 0);
});

test('a rejected beforeSubmit callback clears the prepared draft without issuing a create request', async () => {
  const h = browserHarness();
  await assert.rejects(h.browser.compose(draft, ['/staged/new.png'], true, () => { throw new FishError('BILIBILI_DUPLICATE_DRAFT'); }, () => {}, false), { code: 'BILIBILI_DUPLICATE_DRAFT' });
  assert.equal(h.state.items.length, 0); assert.equal(h.state.text, '');
  assert.equal(h.decisions.filter(decision => decision.url === createUrl).length, 0);
});

test('human rules and captcha gates remain explicit, and an uncertain or challenged create is never retried', async () => {
  const rules = browserHarness({ rules: true });
  let before = 0;
  assert.equal((await rules.browser.compose({ text: draft.text, imageIds: [] }, [], true, () => { before++; }, () => {}, false)).status, 'needs_human_confirmation');
  assert.equal(before, 1); assert.equal(rules.decisions.filter(d => d.url === createUrl).length, 0);
  for (const options of [{ challenge: true }, { noCreateResponse: true }]) {
    const h = browserHarness(options);
    const result = await h.browser.compose({ text: draft.text, imageIds: [] }, [], true, () => {}, () => {}, false);
    assert.equal(result.status, options.challenge ? 'verification_required' : 'unknown');
    assert.equal(h.state.deletes, 0, 'submission latches do not clear an uncertain draft');
    await h.browser.publicationInput({ kind: 'click', x: 25, y: 25 }, () => assert.fail('no retry'), () => {});
    assert.equal(h.decisions.filter(d => d.url === createUrl && d.allowed).length, 1);
  }
  const bad = browserHarness({ badPayload: true });
  const rejected = await bad.browser.compose({ text: draft.text, imageIds: [] }, [], true, () => {}, () => {}, false);
  assert.equal(rejected.status, 'failed'); assert.equal((rejected as any).blockedReason, 'unexpected_scene');
  const preview = browserHarness();
  await preview.browser.compose(draft, ['/staged/test.png'], false, () => assert.fail('preview'), () => {}, false);
  assert.equal(preview.request('https://api.geetest.com/load', 'captcha', undefined, 'GET'), false);
  assert.equal(preview.request(uploadUrl, 'upload-preview'), false);
  assert.equal(rules.request('https://api.geetest.com/load', 'captcha', undefined, 'GET'), true);
  assert.equal(rules.request('https://evil.test/upload', 'evil'), false);
  assert.equal(rules.request(uploadUrl, 'foreign', undefined, 'POST', 'other-session'), false);
});

function toolsHarness(t: TestContext, compose: BilibiliLogin['compose'], publicReader?: ConstructorParameters<typeof BilibiliMcpTools>[2]) {
  const tempRoot = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const directory = fs.mkdtempSync(path.join(tempRoot, 'fish-bilibili-test-'));
  const names = ['FISH_BILIBILI_PUBLISH_UID', 'FISH_BILIBILI_PUBLISH_REQUEST_ID', 'FISH_BILIBILI_OPEN_ONLY'];
  const previous = names.map(name => process.env[name]);
  for (const name of names) delete process.env[name];
  process.env.FISH_BILIBILI_PUBLISH_UID = '12345';
  const login = { compose, awaitingConfirmation: () => false } as unknown as BilibiliLogin;
  const tools = new BilibiliMcpTools(login, directory, publicReader);
  t.after(() => {
    (tools as any).db?.close(); fs.rmSync(directory, { recursive: true, force: true });
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
  });
  const call = async (id: string, args: unknown = { text: draft.text }) => {
    const response = await tools.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_bilibili_dynamic', arguments: args } }, id);
    return (response as any).result.structuredContent;
  };
  const check = async (requestId: string) => {
    const response = await tools.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_bilibili_dynamic', arguments: { requestId } } });
    return (response as any).result.structuredContent;
  };
  return { tools, login, directory, call, check };
}

test('MCP publishing persists idempotent receipts, request conflicts and duplicate-draft prevention', async t => {
  let composeCalls = 0;
  const h = toolsHarness(t, async (_id, _input, _files, uid, beforeSubmit) => {
    assert.equal(uid, '12345'); composeCalls++; beforeSubmit();
    return { status: 'accepted', submitted: true, dynamicId: '987654321', account: { uid, name: '测试账号' } } as any;
  });
  const id = 'a'.repeat(64), other = 'b'.repeat(64);
  stageTiebaImage(h.directory, id, 'M1', png);
  assert.equal((await h.call(id, draft)).status, 'accepted');
  fs.rmSync(path.join(h.directory, 'post-images'), { recursive: true });
  assert.equal((await h.call(id, draft)).reused, true, 'reuse does not require expired staged files');
  assert.equal(composeCalls, 1);
  assert.equal((await h.call(id, { text: '不同的正文' })).error, 'BILIBILI_REQUEST_CONFLICT');
  stageTiebaImage(h.directory, other, 'M1', png);
  assert.equal((await h.call(other, draft)).error, 'BILIBILI_DUPLICATE_DRAFT');
  assert.equal((await h.check(other)).submitted, false);
});

test('beforeSubmit unknown receipts survive transport failure and are never replayed', async t => {
  let calls = 0;
  const h = toolsHarness(t, async (_id, _input, _files, _uid, beforeSubmit) => {
    calls++; beforeSubmit();
    const row = (h.tools as any).db.prepare('SELECT status,result FROM dynamic_receipts WHERE id=?').get('c'.repeat(64));
    assert.equal(row.status, 'unknown'); assert.equal(JSON.parse(row.result).submitted, null);
    throw new FishError('BILIBILI_RESPONSE_LOST');
  });
  const first = await h.call('c'.repeat(64)); assert.equal(first.status, 'unknown'); assert.equal(first.submitted, null);
  assert.equal((await h.call('c'.repeat(64))).reused, true); assert.equal(calls, 1);
});

test('public visibility upgrades accepted receipts only for the matching dynamic and author', async t => {
  let reads = 0;
  const h = toolsHarness(t, async (_id, _input, _files, _uid, beforeSubmit) => {
    beforeSubmit(); return { status: 'accepted', submitted: true, dynamicId: '987654321', account: { uid: '12345', name: '测试' } } as any;
  }, (async (url: string) => {
    reads++; assert.match(url, /^https:\/\/api\.bilibili\.com\/x\/polymer\/web-dynamic\//);
    return { bytes: Buffer.from(JSON.stringify({ code: 0, data: { items: [
      { id_str: '987654321', visible: true, modules: { module_author: { mid: reads < 3 ? 999 : 12345 } } },
    ], item: { id_str: '987654321', modules: { module_author: { mid: 999 } } } } })) };
  }) as any);
  const id = 'd'.repeat(64);
  await h.call(id); assert.equal((await h.check(id)).status, 'accepted'); assert.equal(reads, 2);
  const db = (h.tools as any).db, row = db.prepare('SELECT result FROM dynamic_receipts WHERE id=?').get(id);
  const receipt = JSON.parse(row.result); receipt.publicCheckedAt = 0;
  db.prepare('UPDATE dynamic_receipts SET result=? WHERE id=?').run(JSON.stringify(receipt), id);
  const confirmed = await h.check(id); assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.publicVerified, true);
  assert.equal(confirmed.publicCheckSource, 'public_profile'); assert.equal((await h.check(id)).status, 'confirmed'); assert.equal(reads, 3);
});

test('upload diagnostics are sanitized, bounded and preserved in both MCP replies and stored receipts', async t => {
  const details = { uploadsStarted: 2, uploadsConfirmed: 1, domItems: 1, expected: 2, clearedStaleDraft: true,
    blockedReason: 'text_mismatch', cookie: 'session-secret', path: '/srv/private/auth', rawBody: 'secret-body',
    uploadErrors: Array.from({ length: 20 }, () => ({ code: -412, message: 'token=secret-token /srv/private/file https://example.test/?skey=secret-key ' + 'x'.repeat(500), cookie: 'secret' })) };
  const sanitized = sanitizeBilibiliDiagnostics(details);
  assert.equal((sanitized.uploadErrors as any[]).length, 9);
  assert.ok((sanitized.uploadErrors as any[]).every(error => error.message.length <= 160));
  assert.doesNotMatch(JSON.stringify(sanitized), /secret|\/srv|cookie|rawBody/);
  const h = toolsHarness(t, async () => { throw new ProviderError('BILIBILI_IMAGE_UPLOAD_UNCONFIRMED', details); });
  const id = 'e'.repeat(64), failed = await h.call(id);
  assert.equal(failed.error, 'BILIBILI_IMAGE_UPLOAD_UNCONFIRMED'); assert.equal(failed.submitted, false);
  assert.equal(failed.uploadsStarted, 2); assert.equal(failed.clearedStaleDraft, true);
  assert.equal((await h.check(id)).uploadsConfirmed, 1);
  assert.doesNotMatch(JSON.stringify(failed), /secret|\/srv|rawBody|cookie/);
  assert.match(failed.message, /图片上传/);
});

test('human publication gestures retain the unknown latch even when the browser returns no result', async t => {
  const h = toolsHarness(t, async () => ({ status: 'manual_ready', submitted: false, account: { uid: '12345' } }) as any);
  const id = 'f'.repeat(64); await h.call(id);
  h.login.awaitingConfirmation = () => true;
  h.login.publicationInput = async (_id, _gesture, beforeSubmit) => { beforeSubmit(); return undefined; };
  assert.equal((await h.tools.publicationInput(id, { kind: 'click', x: 10, y: 10 })).publication.status, 'unknown');
  assert.equal((await h.check(id)).submitted, null);
});

test('login checks the live UID before composing and retains only explicit human confirmation windows', async t => {
  let composed = 0, closed = 0;
  t.mock.method(BilibiliBrowser, 'open', async () => ({ identity: async () => ({ uid: '12345', name: '测试' }),
    compose: async () => { composed++; return { status: 'needs_human_confirmation', submitted: false }; }, close: async () => { closed++; } } as unknown as BilibiliBrowser));
  const login = new BilibiliLogin('/unused/mock-profile');
  await assert.rejects(login.compose('a'.repeat(64), draft, [], '54321', () => {}, () => {}, false), { code: 'BILIBILI_ACCOUNT_MISMATCH' });
  assert.equal(composed, 0); assert.equal(closed, 1);
  const result = await login.compose('b'.repeat(64), draft, [], '12345', () => {}, () => {}, false);
  assert.equal(result.status, 'needs_human_confirmation'); assert.equal(login.awaitingConfirmation('b'.repeat(64)), true);
  assert.equal(closed, 1); await login.close(); assert.equal(closed, 2);
});
