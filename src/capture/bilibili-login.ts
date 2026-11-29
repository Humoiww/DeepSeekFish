import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { FishError, codeOf } from '../types.js';
import { ProviderError } from '../diagnostics.js';
import { isBilibiliResourceUrl, isCaptchaResourceUrl, isBilibiliUploadUrl, parseBilibiliUploadResponse,
  normalizeEditorText, validateCreateDynamicPayload, sanitizeBilibiliDiagnostics, sanitizeBilibiliText, isBilibiliDraftStorageKey,
  type BilibiliUploadResult } from './bilibili-policy.js';
import { Pipe } from './cdp.js';
import type { DynamicInput } from '../bilibili/tools.js';

const loginUrl = 'https://passport.bilibili.com/login';
const identityUrl = 'https://api.bilibili.com/x/web-interface/nav';
const browserBinary = '/srv/deepseekfish/capture/browser/chrome-headless-shell';
const loginWindowMs = 5 * 60_000;
const pngPrefix = 'data:image/png;base64,';
const dynamicUrl = 'https://t.bilibili.com/zh-Hans';
const editorSelector = '.bili-dyn-publishing .bili-rich-textarea__inner[contenteditable="true"]';
const submitSelector = '.bili-dyn-publishing__action.launcher:not(.disabled)';
const rulesSelector = '.bili-dyn-specification-popup__footer button.primary';
const rulesUrl = 'https://t.bilibili.com/h5/dynamic/specification';
const imageToggle = '.bili-dyn-publishing__image-upload';
const imageAdd = '.bili-pics-uploader__add';
const createPath = '/x/dynamic/feed/create/dyn';
const preflightPath = '/x/dynamic/feed/create/submit_check';
const nativeChecks = new Set([
  '/x/internal/gaia-gateway/ExClimbWuzhi',
  '/x/internal/gaia-gateway/ExClimbCongLing',
  '/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket',
]);
type DynamicWork = {
  session: string; input: DynamicInput; live: boolean; armed: boolean; attempts: number; expectedUploads: number;
  uploadRequests: Set<string>; uploadResults: Map<string, BilibiliUploadResult>; uploadPending: Set<string>;
  clearedStaleDraft?: boolean; submissionStarted?: boolean;
  request?: string; http?: number; body?: Promise<any>; choose?: (nodeId: number) => void;
  blocked?: string; textMatches?: string; awaitingRules?: boolean;
  preflight?: string; preflightBody?: Promise<any>;
  challenge?: boolean; pointer?: { x: number; y: number };
  click?: {x: number; y: number};
};
export type BilibiliEvidenceStage = 'before' | 'rules' | 'after';
type Evidence = (stage: BilibiliEvidenceStage, image: Buffer) => void;
export type BilibiliGesture = { kind: 'click' | 'pointer_down' | 'pointer_move' | 'pointer_up' | 'scroll'; x: number; y: number; delta?: number };
type Identity = { uid: string; name: string };
type LoginStatus =
  | { state: 'unchecked' | 'signed_out' | 'waiting_scan' | 'expired' }
  | { state: 'logged_in'; identity: Identity; verifiedAt: number };

type BrowserPipe = Pick<Pipe, 'call' | 'onEvent'>;
// A pipe factory and clock keep the real browser workflow testable without Chrome.
type BrowserOptions = { pipe?: (child: ChildProcess, allow: (url: string, event: any) => boolean) => BrowserPipe;
  wait?: (ms: number) => Promise<unknown> };

export class BilibiliBrowser {
  private readonly pipe: BrowserPipe;
  private readonly wait: (ms: number) => Promise<unknown>;
  private readonly pages = new Map<string, Promise<string>>();
  private loginPage?: string;
  private identityPage?: string;
  private identityCheck = 0;
  private closing?: Promise<void>;
  private dynamic?: DynamicWork;

  constructor(private readonly child: ChildProcess, options: BrowserOptions = {}) {
    this.wait = options.wait ?? delay;
    this.pipe = (options.pipe ?? ((child: ChildProcess, allow: (url: string, event: any) => boolean) => new Pipe(child, allow)))(child, (url, event) => this.allow(url, event));
    this.pipe.onEvent = event => {
      const work = this.dynamic;
      if (work) {
        if (event.method === 'Fetch.requestPaused') event.params.sessionId = event.sessionId;
        if (event.sessionId === work.session && event.method === 'Page.fileChooserOpened' && work.choose)
          work.choose(event.params.backendNodeId);
        const id = event.params?.requestId;
        if (event.sessionId === work.session && work.uploadRequests.has(id)) {
          if (event.method === 'Network.loadingFinished' && !work.uploadPending.has(id) && !work.uploadResults.has(id)) {
            work.uploadPending.add(id);
            void this.call('Network.getResponseBody', { requestId: id }, work.session).then(wire => {
              const body = wire.base64Encoded ? Buffer.from(wire.body, 'base64').toString() : wire.body;
              if (!work.uploadResults.has(id)) work.uploadResults.set(id, parseBilibiliUploadResponse(body));
            }).catch(() => {
              work.uploadResults.set(id, { ok: false, code: 'response_unavailable', message: '无法读取上传回执。' });
            }).finally(() => work.uploadPending.delete(id));
          }
          if (event.method === 'Network.loadingFailed')
            work.uploadResults.set(id, { ok: false, code: 'network_failure', message: '图片上传网络请求失败。' });
        }
        const isCreate = work.request && id === work.request;
        const isPreflight = work.preflight && id === work.preflight;
        if ((isCreate || isPreflight) && event.sessionId === work.session) {
          if (isCreate && event.method === 'Network.responseReceived') work.http = event.params.response.status;
          if (event.method === 'Network.loadingFinished') {
            const response = this.call('Network.getResponseBody', { requestId: id }, work.session).then(wire => {
              const body = wire.base64Encoded ? Buffer.from(wire.body, 'base64').toString() : wire.body;
              if (typeof body === 'string' && body.length < 64_000) return JSON.parse(body);
            }).catch(() => undefined);
            if (isCreate) work.body = response;
            else work.preflightBody = response;
          }
          if (isCreate && event.method === 'Network.loadingFailed') work.body = Promise.resolve(undefined);
        }
      }
      if (event.method !== 'Target.attachedToTarget') return;
      const { sessionId, targetInfo } = event.params;
      const ready = this.setup(sessionId, targetInfo.type === 'page');
      ready.catch(() => {});
      if (targetInfo.type === 'page') this.pages.set(targetInfo.targetId, ready);
    };
  }

  private allow(raw: string, event: any) {
    if (this.dynamic?.live && isCaptchaResourceUrl(raw) && ['GET', 'POST', 'OPTIONS'].includes(event.request.method))
      return true;
    if (!isBilibiliResourceUrl(raw)) return false;
    const work = this.dynamic;
    if (!work || ['GET', 'HEAD', 'OPTIONS'].includes(event.request.method)) return true;
    if (!work.live || event.request.method !== 'POST' || event.sessionId !== work.session) return false;
    const url = new URL(raw);
    if (url.origin === 'https://data.bilibili.com' && ['/log/web', '/v2/log/web'].includes(url.pathname)) return true;
    if (isBilibiliUploadUrl(raw)) {
      if (work.armed || work.attempts || work.submissionStarted || !event.networkId) return false;
      if (work.uploadRequests.has(event.networkId)) return true;
      if (work.uploadRequests.size >= work.expectedUploads) return false;
      work.uploadRequests.add(event.networkId);
      return true;
    }
    if (url.origin !== 'https://api.bilibili.com') return false;
    if (nativeChecks.has(url.pathname)) return true;
    if (work.challenge && /^\/x\/gaia-vgate\/v1\/(?:register|validate)$/.test(url.pathname)) return true;
    if (!work.armed || work.attempts) return false;
    if (url.pathname === preflightPath) {
      work.preflight = event.networkId;
      work.preflightBody = undefined;
      return true;
    }
    if (url.pathname !== createPath) {
      if (/\/creat[e]|\/publish/.test(url.pathname)) work.blocked = 'unexpected_endpoint';
      return false;
    }
    if (!event.networkId) {
      work.blocked = 'request_not_trackable';
      return false;
    }
    const validation = validateCreateDynamicPayload(event.request.postData, work.input);
    if (!validation.ok) {
      work.blocked = validation.reason;
      return false;
    }
    work.armed = false;
    work.attempts = 1;
    work.request = event.networkId;
    return true;
  }

  static async open(profile: string) {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(profile).isDirectory()) throw new FishError('BILIBILI_PROFILE_INVALID');
    const child = spawn(browserBinary, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
      '--no-first-run', '--disable-sync', '--password-store=basic', '--disk-cache-size=8388608',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      detached: true,
      env: { PATH: '/usr/bin:/bin', HOME: profile, TMPDIR: '/tmp', LANG: 'C.UTF-8' },
    });
    child.stderr!.resume();
    const browser = new BilibiliBrowser(child);
    try {
      await browser.call('Browser.setDownloadBehavior', { behavior: 'deny' });
      await browser.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      return browser;
    } catch {
      await browser.close();
      throw new FishError('BILIBILI_BROWSER_START_FAILED');
    }
  }

  private call(method: string, params = {}, session?: string) {
    return this.pipe.call(method, params, session, 8_000);
  }

  private async setup(session: string, page: boolean) {
    await this.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, session);
    if (page) {
      await this.call('Page.enable', {}, session);
      await this.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
    }
    await this.call('Runtime.runIfWaitingForDebugger', {}, session);
    return session;
  }

  private async page() {
    const { targetId } = await this.call('Target.createTarget', { url: 'about:blank' });
    const ready = this.pages.get(targetId);
    if (!ready) throw new FishError('BILIBILI_PAGE_UNAVAILABLE');
    return await ready;
  }

  private async navigate(session: string, url: string) {
    const result = await this.call('Page.navigate', { url }, session);
    if (result.errorText || result.isDownload) throw new FishError('BILIBILI_PAGE_UNAVAILABLE');
  }

  private async evaluate(session: string, expression: string) {
    const response = await this.call('Runtime.evaluate', { expression, returnByValue: true }, session);
    return response.result?.value;
  }

  private async clearEditor(session: string) {
    const cleared = await this.evaluate(session, `(() => {
      if (location.origin !== 'https://t.bilibili.com') return false;
      for (const item of document.querySelectorAll('.bili-pics-uploader__item')) {
        item.querySelector('[class*="remove"],[class*="delete"],[class*="close"],[aria-label*="删除"],[title*="删除"]')?.click();
      }
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      if (!editor) return false;
      const range = document.createRange(), selection = getSelection();
      editor.focus(); range.selectNodeContents(editor); selection.removeAllRanges(); selection.addRange(range);
      document.execCommand('delete');
      editor.textContent = '';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      // Only this origin's dynamic drafts; no broad clear or auth storage access.
      for (const key of Object.keys(localStorage)) if ((${isBilibiliDraftStorageKey.toString()})(key)) localStorage.removeItem(key);
      return true;
    })()`);
    if (!cleared) return false;
    for (let i = 0; i < 12; i++) {
      if (await this.evaluate(session, `(() => {
        const editor = document.querySelector(${JSON.stringify(editorSelector)});
        return location.origin === 'https://t.bilibili.com' && !!editor &&
          !(${normalizeEditorText.toString()})(editor.innerText).trim() && !document.querySelector('.bili-pics-uploader__item');
      })()`)) return true;
      await this.wait(250);
    }
    return false;
  }

  private diagnostics(work: DynamicWork, domItems?: number) {
    const results = [...work.uploadResults.values()];
    return sanitizeBilibiliDiagnostics({ clearedStaleDraft: work.clearedStaleDraft, blockedReason: work.blocked,
      ...(work.expectedUploads ? { uploadsStarted: work.uploadRequests.size, uploadsConfirmed: results.filter(result => result.ok).length,
        uploadErrors: results.filter(result => !result.ok), expected: work.expectedUploads, domItems } : {}),
    });
  }

  private async attachImages(work: DynamicWork, files: string[]) {
    const { session } = work;
    const evaluate = (expression: string) => this.evaluate(session, expression);
    if (!await evaluate(`!!document.querySelector(${JSON.stringify(imageToggle)})`))
      throw new FishError('BILIBILI_IMAGE_CONTROL_UNAVAILABLE');
    await this.call('Page.setInterceptFileChooserDialog', { enabled: true }, session);
    await evaluate(`document.querySelector(${JSON.stringify(imageToggle)})?.click()`);
    let add = false;
    for (let i = 0; i < 20 && !add; i++) {
      add = !!await evaluate(`!!document.querySelector(${JSON.stringify(imageAdd)})`);
      if (!add) await this.wait(250);
    }
    if (!add) throw new FishError('BILIBILI_IMAGE_CONTROL_UNAVAILABLE');
    let node: number | undefined;
    work.choose = id => { node = id; };
    await evaluate(`document.querySelector(${JSON.stringify(imageAdd)})?.click()`);
    for (let i = 0; i < 4 && !node; i++) await this.wait(250);
    if (node) await this.call('DOM.setFileInputFiles', { backendNodeId: node, files }, session);
    else {
      const { root } = await this.call('DOM.getDocument', {}, session);
      const { nodeId } = await this.call('DOM.querySelector', { nodeId: root.nodeId, selector: '.bili-pics-uploader input[type="file"]' }, session);
      if (!nodeId) throw new FishError('BILIBILI_IMAGE_CONTROL_UNAVAILABLE');
      await this.call('DOM.setFileInputFiles', { nodeId, files }, session);
    }
    work.choose = undefined;
    let domItems = 0;
    for (let i = 0; i < 80; i++) {
      const results = [...work.uploadResults.values()], errors = results.filter(result => !result.ok);
      const confirmed = results.filter(result => result.ok).length;
      if (errors.length) throw new ProviderError('BILIBILI_IMAGE_UPLOAD_UNCONFIRMED', this.diagnostics(work, domItems));
      const dom = await evaluate(`(() => {
        const items = [...document.querySelectorAll('.bili-pics-uploader__item')];
        const remote = src => { try {
          const u = new URL(src, location.href);
          return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.port &&
            ['hdslb.com','biliimg.com'].some(d => u.hostname === d || u.hostname.endsWith('.' + d));
        } catch { return false; } };
        const visible = e => !!e.getBoundingClientRect().width && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden';
        const loading = e => /(?:^|[-_ ])loading(?:$|[-_ ])/.test(e.className) && visible(e) ||
          [...e.querySelectorAll('[class*="loading"],[class*="spinner"],[aria-busy="true"]')].some(visible);
        const ready = items.filter(e => !loading(e) && ([...e.querySelectorAll('img[src]')].some(img =>
          remote(img.src) || img.src.startsWith('blob:')) || [e,...e.querySelectorAll('*')].some(n =>
            getComputedStyle(n).backgroundImage !== 'none' && !!getComputedStyle(n).backgroundImage)));
        return { domItems: items.length, readyItems: ready.length, loading: items.some(loading),
          remoteImages: items.filter(e => !loading(e) && [...e.querySelectorAll('img[src]')].some(img => remote(img.src))).length };
      })()`);
      domItems = Number.isSafeInteger(dom?.domItems) ? dom.domItems : 0;
      if ([...work.uploadResults.values()].some(result => !result.ok)) continue;
      if (!dom?.loading && (confirmed >= files.length && dom?.readyItems >= files.length || dom?.remoteImages >= files.length)) return;
      await this.wait(250);
    }
    throw new ProviderError('BILIBILI_IMAGE_UPLOAD_UNCONFIRMED', this.diagnostics(work, domItems));
  }

  async compose(input: DynamicInput, files: string[], live: boolean, beforeSubmit: () => void, evidence: Evidence, manualOnly: boolean) {
    const session = await this.page();
    const work = this.dynamic = { session, input, live, armed: false, attempts: 0, expectedUploads: files.length,
      uploadRequests: new Set<string>(), uploadResults: new Map<string, BilibiliUploadResult>(), uploadPending: new Set<string>() } as DynamicWork;
    const evaluate = (expression: string) => this.evaluate(session, expression);
    const until = async (expression: string, rounds: number) => {
      for (let i = 0; i < rounds; i++) {
        if (await evaluate(expression)) return true;
        await this.wait(250);
      }
      return false;
    };
    const editor = 'document.querySelector(' + JSON.stringify(editorSelector) + ')';
    const submit = 'document.querySelector(' + JSON.stringify(submitSelector) + ')';
    const text = `(${normalizeEditorText.toString()})(${editor}?.innerText ?? '')`;
    const textMatches = `(${text} === ${JSON.stringify(normalizeEditorText(input.text))})`;
    work.textMatches = textMatches;
    try {
      await this.call('Network.enable', { maxPostDataSize: 16_384 }, session);
      await this.call('Page.bringToFront', {}, session);
      await this.call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }, session);
      await this.navigate(session, dynamicUrl);
      if (!await until(`location.origin === 'https://t.bilibili.com' && !!${editor}?.getBoundingClientRect().width`, 32))
        throw new FishError('BILIBILI_EDITOR_UNAVAILABLE');
      await this.wait(1500); // The native editor restores local drafts after mounting.
      if (await evaluate(`${text}.trim() !== '' || !!document.querySelector('.bili-pics-uploader__item')`)) {
        if (!await this.clearEditor(session).catch(() => false)) throw new FishError('BILIBILI_EDITOR_ALREADY_HAS_DRAFT');
        work.clearedStaleDraft = true;
      }
      await evaluate(`${editor}.focus()`);
      await this.call('Input.insertText', { text: input.text }, session);
      if (!await until(textMatches, 12)) throw new FishError('BILIBILI_EDITOR_TEXT_MISMATCH');
      if (!await until(`!!${submit}?.getBoundingClientRect().width`, 12)) throw new FishError('BILIBILI_SUBMIT_CONTROL_UNAVAILABLE');
      if (files.length && live) await this.attachImages(work, files);
      const diagnostics = this.diagnostics(work);
      if (!live) {
        await this.clearEditor(session);
        return { status: 'preview', submitted: false, editorVerified: true, stagedImages: files.length, uploadedImages: 0,
          ...diagnostics, message: '已核对官网编辑器中的正文。预演图片只暂存在本机。' };
      }
      await this.saveEvidence(work, 'before', evidence);
      if (manualOnly) return { status: 'manual_ready', submitted: false, editorVerified: true, ...diagnostics };
      const point = await this.publicationPoint(work, submitSelector, '发布');
      if (!point) throw new FishError('BILIBILI_SUBMIT_CONTROL_UNAVAILABLE');
      return { ...await this.clickPublication(work, point, beforeSubmit, evidence), ...diagnostics };
    } catch (error) {
      if (live) await this.saveEvidence(work, 'before', evidence);
      if (!work.attempts && !work.submissionStarted) await this.clearEditor(session).catch(() => false);
      throw new ProviderError(codeOf(error), { ...this.diagnostics(work),
        ...sanitizeBilibiliDiagnostics(error instanceof ProviderError ? error.diagnostic : undefined) }, error);
    } finally {
      work.choose = undefined;
      if (live && files.length) await this.call('Page.setInterceptFileChooserDialog', { enabled: false }, session).catch(() => {});
    }
  }

  private async publicationPoint(work: DynamicWork, selector: string, label: string) {
    return this.evaluate(work.session, `(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      if (location.origin !== 'https://t.bilibili.com' || !e || e.disabled ||
        e.textContent.trim() !== ${JSON.stringify(label)} || !${work.textMatches}) return;
      e.scrollIntoView({ block: 'nearest' });
      const { x, y, width, height } = e.getBoundingClientRect(), px = x + width / 2, py = y + height / 2;
      if (width > 0 && height > 0 && e.contains(document.elementFromPoint(px, py))) return { x: px, y: py };
    })()`);
  }

  private async rulesVisible(work: DynamicWork) {
    return this.evaluate(work.session, `(() => {
      const button = document.querySelector(${JSON.stringify(rulesSelector)});
      const frame = document.querySelector('.bili-dyn-specification-popup__content iframe');
      const url = frame && new URL(frame.src);
      return location.origin === 'https://t.bilibili.com' && url && url.origin + url.pathname === ${JSON.stringify(rulesUrl)} &&
        !!button?.getBoundingClientRect().width && button.textContent.trim() === '确认并发送';
    })()`);
  }

  private async saveEvidence(work: DynamicWork, stage: BilibiliEvidenceStage, evidence: Evidence) {
    try {
      const screenshot = await this.call('Page.captureScreenshot', { format: 'jpeg', quality: 82 }, work.session);
      if (typeof screenshot.data === 'string' && screenshot.data.length < 2_000_000)
        evidence(stage, Buffer.from(screenshot.data, 'base64'));
    } catch { /* Evidence must not change the delivery receipt. */ }
  }

  async publicationFrame() {
    const work = this.dynamic;
    if (!work) throw new FishError('BILIBILI_RULES_WINDOW_CHANGED');
    const frame = await this.call('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, work.session);
    if (typeof frame.data !== 'string' || frame.data.length > 2_000_000) throw new FishError('BILIBILI_RESPONSE_INVALID');
    return Buffer.from(frame.data, 'base64');
  }

  async publicationInput(v: BilibiliGesture, beforeSubmit: () => void, evidence: Evidence) {
    const work = this.dynamic;
    if (!work || await this.evaluate(work.session, 'location.origin') !== 'https://t.bilibili.com')
      throw new FishError('BILIBILI_RULES_WINDOW_CHANGED');
    const { session } = work;
    const point = { x: v.x, y: v.y };
    const mouse = (type: string, params = {}) => this.call('Input.dispatchMouseEvent', { type, ...point, ...params }, session);
    if (v.kind === 'scroll') {
      await mouse('mouseWheel', { deltaX: 0, deltaY: v.delta });
      return;
    }
    if (v.kind === 'pointer_down') {
      if (work.pointer) await mouse('mouseReleased', { button: 'left', buttons: 0 });
      work.pointer = point;
      await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
      return;
    }
    if (v.kind === 'pointer_move') {
      if (work.pointer) await mouse('mouseMoved', { button: 'left', buttons: 1 });
      return;
    }
    if (v.kind === 'click' && !work.attempts && !work.challenge) {
      const hit = await this.evaluate(session, `(() => {
        if (!${work.textMatches}) return;
        const target = document.elementFromPoint(${point.x}, ${point.y});
        const button = target?.closest(${JSON.stringify(rulesSelector)});
        if (button && !button.disabled && button.textContent.trim() === '确认并发送') return 'rules';
        const submit = target?.closest(${JSON.stringify(submitSelector)});
        if (submit?.textContent.trim() === '发布') return 'publish';
      })()`);
      if (hit === 'rules' && await this.rulesVisible(work) || hit === 'publish')
        return this.clickPublication(work, point, beforeSubmit, evidence, hit === 'rules');
    }
    // An explicit challenge can resume the same original submission after a
    // human interacts with the page. A request with uncertain delivery stays disarmed.
    const mayContinue = work.challenge && work.attempts === 0;
    if (mayContinue) {
      beforeSubmit();
      work.submissionStarted = true;
      work.armed = true;
      work.preflight = undefined;
      work.preflightBody = undefined;
      work.blocked = undefined;
    }
    try {
      if (v.kind === 'click') {
        await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
        await mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
      } else if (work.pointer) {
        work.pointer = undefined;
        await mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
      }
      if (mayContinue) return await this.waitPublication(work, point, evidence, true, true);
    } finally {
      work.armed = false;
    }
  }

  private async clickPublication(work: DynamicWork, point: {x: number; y: number}, beforeSubmit: () => void, evidence: Evidence, confirming = false) {
    const { session } = work;
    if (work.attempts) throw new FishError('BILIBILI_RECEIPT_UNCONFIRMED');
    beforeSubmit();
    work.submissionStarted = true;
    work.awaitingRules = false;
    work.click = point;
    work.armed = true;
    work.blocked = undefined;
    work.preflight = undefined;
    work.preflightBody = undefined;
    try {
      await this.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, session);
      await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 }, session);
      await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 }, session);
      const result = await this.waitPublication(work, point, evidence, confirming);
      if (!result) throw new FishError('BILIBILI_RECEIPT_UNCONFIRMED');
      return result;
    } finally {
      work.armed = false;
    }
  }

  private async waitPublication(work: DynamicWork, point: {x: number; y: number}, evidence: Evidence, confirming: boolean, continuing = false) {
    const { session } = work;
    for (let i = 0; i < 48 && !work.body; i++) {
      if (!confirming && !work.attempts && await this.rulesVisible(work)) {
        work.armed = false;
        work.awaitingRules = true;
        await this.wait(350); // Give the official rules iframe a chance to render its text.
        await this.saveEvidence(work, 'rules', evidence);
        return { status: 'needs_human_confirmation', submitted: false, reason: 'community_rules',
          message: '官网需要阅读动态使用规范并点击「确认并发送」。', click: point };
      }
      await this.wait(250);
    }
    work.armed = false;
    const payload = await work.body;
    const preflight = await work.preflightBody;
    const code = payload?.code;
    await this.saveEvidence(work, 'after', evidence);
    const id = payload?.data?.dyn_id_str ?? payload?.data?.dyn_id;
    if (code === 0 && (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d{0,23}$/.test(String(id)))
      return { status: 'accepted', submitted: true, dynamicId: String(id), url: 'https://www.bilibili.com/opus/' + id,
        publicVerified: false, platformCode: code, httpStatus: work.http };
    const notice = await this.evaluate(session, `(() => {
      const visible = e => !!e.getBoundingClientRect().width && getComputedStyle(e).visibility !== 'hidden';
      const challenge = [...document.querySelectorAll('iframe[src*="captcha"],.geetest_panel,.geetest_popup_wrap')].some(visible);
      const message = [...document.querySelectorAll('[role="alert"],[role="dialog"],[class*="toast"]')]
        .filter(visible).map(e => e.innerText?.trim()).find(text => text && /滑块|验证码|人机验证|安全验证|请完成验证|实名|绑定手机/.test(text));
      return { challenge, message: message?.slice(0, 120) };
    })()`).catch(() => undefined);
    if (notice?.challenge || /滑块|验证码|人机验证|安全验证|请完成验证/.test(notice?.message ?? payload?.message ?? preflight?.message ?? '')) {
      const submitted = !!work.attempts;
      work.challenge = true;
      return { status: 'verification_required', submitted, error: 'BILIBILI_HUMAN_VERIFICATION', observedChallenge: true, click: point,
        ...(notice?.message ? { message: sanitizeBilibiliText(notice.message) } : {}) };
    }
    if (!work.attempts && continuing) return;
    if (!work.attempts && Number.isSafeInteger(preflight?.code) && preflight.code !== 0) return {
      status: [-352, -412].includes(preflight.code) ? 'risk_control' : 'rejected',
      submitted: false, error: 'BILIBILI_PREFLIGHT_' + preflight.code, platformCode: preflight.code,
      ...(typeof preflight.message === 'string' ? { message: sanitizeBilibiliText(preflight.message) } : {}),
      click: point,
    };
    if (!work.attempts) return { status: 'failed', submitted: false, error: 'BILIBILI_SUBMIT_NOT_OBSERVED', click: point,
      ...(work.blocked ? { blockedReason: work.blocked } : {}),
      ...(notice?.message ? { message: sanitizeBilibiliText(notice.message) } : {}) };
    if (Number.isSafeInteger(code) && code !== 0) return {
      status: [-352, -412].includes(code) ? 'risk_control' : 'rejected', submitted: true,
      error: 'BILIBILI_PLATFORM_' + code, platformCode: code, httpStatus: work.http,
    };
    return { status: 'unknown', submitted: true, error: 'BILIBILI_RECEIPT_UNCONFIRMED' };
  }

  async start() {
    this.loginPage ??= await this.page();
    await this.navigate(this.loginPage, loginUrl);
    for (let attempt = 0; attempt < 32; attempt++) {
      const qr = await this.qr();
      if (qr) return qr;
      await this.wait(250);
    }
    throw new FishError('BILIBILI_QR_UNAVAILABLE');
  }

  private async qr() {
    if (!this.loginPage) return undefined;
    // Only return the original QR image from the official login page.
    // Never export cookies, the login URL inside the image, or the rest of the page.
    const src = await this.evaluate(this.loginPage, `(() => {
      if (location.origin !== 'https://passport.bilibili.com' || location.pathname !== '/login') return;
      const image = document.querySelector('.login-scan__qrcode img');
      if (image?.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > 0) return image.src;
    })()`);
    if (typeof src !== 'string' || !src.startsWith(pngPrefix) || src.length > 256_000) return undefined;
    const bytes = Buffer.from(src.slice(pngPrefix.length), 'base64');
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
    return bytes;
  }

  async identity(): Promise<Identity | null> {
    // A separate tab reads the current first-party account response without
    // navigating away from the QR screen or waiting for its redirect.
    this.identityPage ??= await this.page();
    const url = identityUrl + '?_=' + Date.now() + '-' + (++this.identityCheck);
    await this.navigate(this.identityPage, url);
    for (let attempt = 0; attempt < 16; attempt++) {
      const result = await this.evaluate(this.identityPage, `(() => {
        if (location.href !== ${JSON.stringify(url)} || !document.body) return;
        try {
          const value = JSON.parse(document.body.innerText);
          return { code: value.code, loggedIn: value.data?.isLogin,
            uid: String(value.data?.mid ?? ''), name: value.data?.uname };
        } catch {
          if (document.readyState === 'complete') return { invalid: true };
        }
      })()`);
      if (result) {
        if (result.code === -101 || (result.code === 0 && result.loggedIn === false)) return null;
        if (result.code === 0 && result.loggedIn === true && /^[1-9]\d{0,19}$/.test(result.uid) &&
          typeof result.name === 'string' && result.name.trim()) return { uid: result.uid, name: result.name.slice(0, 100) };
        if ([-352, -412].includes(result.code)) throw new FishError('BILIBILI_IDENTITY_RISK_CONTROL');
        throw new FishError('BILIBILI_IDENTITY_INVALID');
      }
      await this.wait(250);
    }
    throw new FishError('BILIBILI_IDENTITY_UNAVAILABLE');
  }

  close() {
    return this.closing ??= this.stop();
  }

  private async stop() {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const ended = once(this.child, 'exit').catch(() => {});
    await this.pipe.call('Browser.close', {}, undefined, 1500).catch(() => {});
    await Promise.race([ended, delay(1500)]);
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try { process.kill(-this.child.pid, 'SIGKILL'); } catch {}
      await Promise.race([ended, delay(500)]);
    }
  }
}

export class BilibiliLogin {
  private browser?: BilibiliBrowser;
  private publication?: { id: string; browser: BilibiliBrowser; account: Identity };
  private currentQr?: Buffer;
  private timer?: NodeJS.Timeout;
  private state: LoginStatus = { state: 'unchecked' };
  private pending = Promise.resolve();

  constructor(private readonly profile: string) {}

  status() { return this.state; }

  private run<T>(work: () => Promise<T>) {
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  start() {
    return this.run(async () => {
      if (this.publication) return this.state;
      await this.closeBrowser();
      this.state = { state: 'unchecked' };
      const browser = this.browser = await BilibiliBrowser.open(this.profile);
      try {
        const identity = await browser.identity();
        if (identity) return await this.confirmed(identity);
        this.currentQr = await browser.start();
        this.state = { state: 'waiting_scan' };
        this.timer = setTimeout(() => {
          void this.run(async () => {
            if (this.browser !== browser) return;
            this.state = { state: 'expired' };
            await this.closeBrowser();
          });
        }, loginWindowMs);
        this.timer.unref();
        return this.state;
      } catch (error) {
        await this.closeBrowser();
        throw error;
      }
    });
  }

  check() {
    return this.run(async () => {
      if (this.publication) return this.state;
      const waiting = this.state.state === 'waiting_scan';
      if (!waiting) this.state = { state: 'unchecked' };
      const browser = this.browser ??= await BilibiliBrowser.open(this.profile);
      try {
        const identity = await browser.identity();
        if (identity) return await this.confirmed(identity);
        if (!waiting) this.state = { state: 'signed_out' };
        return this.state;
      } finally {
        if (!waiting) await this.closeBrowser();
      }
    });
  }

  qr() {
    return this.run(async () => {
      if (this.state.state !== 'waiting_scan' || !this.currentQr) throw new FishError('BILIBILI_QR_UNAVAILABLE');
      return this.currentQr;
    });
  }

  close() {
    return this.run(async () => {
      await this.closeBrowser();
      await this.publication?.browser.close();
      this.publication = undefined;
    });
  }

  awaitingConfirmation(id: string) { return this.publication?.id === id; }

  publicationFrame(id: string) {
    if (this.publication?.id !== id) throw new FishError('BILIBILI_RULES_WINDOW_CHANGED');
    return this.publication.browser.publicationFrame();
  }

  compose(id: string, input: DynamicInput, files: string[], publishUid: string | undefined, beforeSubmit: () => void, evidence: Evidence, manualOnly: boolean) {
    return this.run(async () => {
      if (this.state.state === 'waiting_scan') throw new FishError('BILIBILI_SIGNIN_PENDING');
      if (this.publication) throw new FishError('BILIBILI_RULES_WINDOW_OPEN');
      const browser = await BilibiliBrowser.open(this.profile);
      try {
        const identity = await browser.identity();
        if (!identity) throw new FishError('BILIBILI_LOGIN_REQUIRED');
        if (publishUid && identity.uid !== publishUid) throw new FishError('BILIBILI_ACCOUNT_MISMATCH');
        this.state = { state: 'logged_in', identity, verifiedAt: Date.now() };
        const result = await browser.compose(input, files, !!publishUid, beforeSubmit, evidence, manualOnly);
        if (['manual_ready', 'needs_human_confirmation', 'verification_required'].includes(result.status))
          this.publication = { id, browser, account: identity };
        return { ...result, account: identity };
      } finally {
        if (this.publication?.browser !== browser) await browser.close();
      }
    });
  }

  publicationInput(id: string, gesture: BilibiliGesture, beforeSubmit: () => void, evidence: Evidence) {
    return this.run(async () => {
      const work = this.publication;
      if (!work || work.id !== id) throw new FishError('BILIBILI_RULES_WINDOW_CHANGED');
      const result = await work.browser.publicationInput(gesture, beforeSubmit, evidence);
      if (!result) return;
      if (['accepted', 'unknown'].includes(result.status) || result.submitted && ['rejected', 'risk_control'].includes(result.status)) {
        this.publication = undefined;
        await work.browser.close();
      }
      return { ...result, account: work.account };
    });
  }

  private async confirmed(identity: Identity) {
    this.state = { state: 'logged_in', identity, verifiedAt: Date.now() };
    await this.closeBrowser();
    return this.state;
  }

  private async closeBrowser() {
    clearTimeout(this.timer);
    this.currentQr = undefined;
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close();
  }
}
