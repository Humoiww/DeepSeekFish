import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { bilibiliRequestId, bilibiliTools, dynamicInput } from '../bilibili/tools.js';
import { codeOf, FishError } from '../types.js';
import { tiebaImagePaths } from '../tieba/images.js';
import { readPublic } from '../search/public-web.js';
import type { BilibiliEvidenceStage, BilibiliGesture, BilibiliLogin } from './bilibili-login.js';
import { ProviderError } from '../diagnostics.js';
import { sanitizeBilibiliDiagnostics } from './bilibili-policy.js';

const evidenceStages: BilibiliEvidenceStage[] = ['before', 'rules', 'after'];

const safeErrors: Record<string, string> = {
  BILIBILI_LOGIN_REQUIRED: '请在 WebUI 的 B 站账号面板扫码登录。',
  BILIBILI_SIGNIN_PENDING: '请先在 B 站 App 确认扫码登录。',
  BILIBILI_IDENTITY_RISK_CONTROL: 'B 站当前限制账号身份查询。',
  BILIBILI_ACCOUNT_MISMATCH: '当前 B 站账号与授权发布的 UID 不一致。',
  BILIBILI_EDITOR_ALREADY_HAS_DRAFT: '官网残留草稿未能清理，请在账号面板检查。',
  BILIBILI_EDITOR_UNAVAILABLE: '已登录，但官网未加载动态编辑器。',
  BILIBILI_EDITOR_TEXT_MISMATCH: '官网编辑器里的实际正文与原稿不一致。',
  BILIBILI_SUBMIT_CONTROL_UNAVAILABLE: '官网未显示发布按钮。',
  BILIBILI_RULES_WINDOW_OPEN: 'B 站已经打开使用规范，请先处理账号面板里的原稿。',
  BILIBILI_RULES_WINDOW_CHANGED: '当前官网确认窗口已关闭或改变。',
  BILIBILI_IMAGE_CONTROL_UNAVAILABLE: '官网图片控件暂不可用。',
  BILIBILI_IMAGE_UPLOAD_UNCONFIRMED: '官网没有确认全部图片上传完成。',
  BILIBILI_DRAFT_INVALID: '只能提供 text 和可选 imageIds。',
  BILIBILI_TEXT_INVALID: '正文需为 1–1000 字的非空文本。',
  BILIBILI_IMAGES_INVALID: '请提供有效且不重复的图库 ID，最多 9 张。',
  BILIBILI_REQUEST_CONFLICT: '同一请求编号对应的正文或图片发生变化，请核对原请求。',
  BILIBILI_DUPLICATE_DRAFT: '相同动态已有已受理或待确认的回执，请查询原请求。',
  BILIBILI_RECEIPT_UNCONFIRMED: '提交结果暂未确认，请查询原请求，不要重复发送。',
};

const failureDiagnostics = (error: unknown) => sanitizeBilibiliDiagnostics(error instanceof ProviderError ? error.diagnostic : undefined);

function toolResult(value: Record<string, unknown>) {
  const isError = typeof value.error === 'string';
  return { isError, structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export class BilibiliMcpTools {
  private db?: DatabaseSync;
  private readonly publicChecks = new Map<string, Promise<any>>();

  constructor(private readonly login: BilibiliLogin, private readonly directory: string, private readonly publicReader = readPublic) {}

  private get ledger() {
    if (!this.db) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(path.join(this.directory, 'receipts.sqlite'));
      this.db.exec(`CREATE TABLE IF NOT EXISTS dynamic_receipts (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL, updated INTEGER NOT NULL
      ); CREATE INDEX IF NOT EXISTS dynamic_drafts ON dynamic_receipts(fingerprint,status,updated);`);
    }
    return this.db;
  }

  async handle(message: any, metadataId?: string) {
    if (message?.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    if (message.id === undefined) return;
    const respond = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') return respond({
      protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'deepseekfish-bilibili', version: '1.0.0' },
    });
    if (message.method === 'tools/list') return respond({ tools: bilibiliTools });
    if (message.method === 'tools/call') {
      try {
        const args = message.params?.arguments;
        if (message.params?.name === 'check_bilibili_dynamic') {
          if (!bilibiliRequestId(args?.requestId) || Object.keys(args).length !== 1) throw new FishError('BILIBILI_REQUEST_INVALID');
          const receipt = await this.readReceipt(args.requestId);
          return respond(toolResult(receipt ?? { status: 'unavailable', requestId: args.requestId, error: 'BILIBILI_RECEIPT_NOT_FOUND' }));
        }
        if (message.params?.name === 'publish_bilibili_dynamic' && bilibiliRequestId(metadataId))
          return respond(toolResult(await this.publish(metadataId, args)));
      } catch (error) {
        const code = codeOf(error);
        return respond(toolResult({ status: 'failed', submitted: false, error: code, message: safeErrors[code] ?? 'B 站工具未能完成当前步骤。', ...failureDiagnostics(error) }));
      }
    }
    return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method or tool not found' } };
  }

  private byId(id: string) {
    const entry = this.ledger.prepare('SELECT result,updated FROM dynamic_receipts WHERE id=?').get(id);
    return entry ? { ...JSON.parse(String(entry.result)), recordedAt: Number(entry.updated) } : undefined;
  }

  private evidencePath(id: string, stage: BilibiliEvidenceStage) {
    return path.join(this.directory, 'evidence', id, stage + '.jpg');
  }

  private saveEvidence(id: string, stage: BilibiliEvidenceStage, bytes: Buffer) {
    const filename = this.evidencePath(id, stage);
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename, bytes, { mode: 0o600 });
  }

  publicationFrame(id: unknown, stage: unknown) {
    if (!bilibiliRequestId(id)) throw new FishError('BILIBILI_REQUEST_INVALID');
    if (stage === 'live') return this.login.publicationFrame(id);
    if (!evidenceStages.includes(stage as BilibiliEvidenceStage))
      throw new FishError('BILIBILI_REQUEST_INVALID');
    const filename = this.evidencePath(id, stage as BilibiliEvidenceStage);
    if (!fs.existsSync(filename)) throw new FishError('BILIBILI_EVIDENCE_NOT_FOUND');
    return fs.readFileSync(filename);
  }

  async latestPublication(verify = true) {
    const entry = this.ledger.prepare(`SELECT id FROM dynamic_receipts
      WHERE status IN ('manual_ready','needs_human_confirmation','confirming','verification_required','accepted','confirmed','rejected','risk_control','unknown')
        OR (status='failed' AND json_extract(result,'$.click') IS NOT NULL)
      ORDER BY updated DESC LIMIT 1`).get();
    if (!entry) return { publication: null };
    const id = String(entry.id);
    return { publication: verify ? await this.readReceipt(id) : this.byId(id), live: this.login.awaitingConfirmation(id),
      evidence: evidenceStages.filter(stage => fs.existsSync(this.evidencePath(id, stage))) };
  }

  async publicationInput(id: unknown, input: unknown) {
    if (!bilibiliRequestId(id)) throw new FishError('BILIBILI_REQUEST_INVALID');
    const gesture = input as BilibiliGesture | null;
    if (!gesture || !['click', 'pointer_down', 'pointer_move', 'pointer_up', 'scroll'].includes(gesture.kind) ||
      !Number.isFinite(gesture.x) || !Number.isFinite(gesture.y) || gesture.x < 0 || gesture.x >= 1200 ||
      gesture.y < 0 || gesture.y >= 900 || (gesture.kind === 'scroll' && (!Number.isFinite(gesture.delta) || Math.abs(gesture.delta!) > 900)))
      throw new FishError('BILIBILI_REQUEST_INVALID');
    const current = this.byId(id);
    if (!current || !this.login.awaitingConfirmation(id))
      throw new FishError('BILIBILI_RULES_WINDOW_CHANGED');
    const update = (result: Record<string, unknown>) => {
      const value = { ...sanitizeBilibiliDiagnostics(current), requestId: id, ...result };
      this.ledger.prepare('UPDATE dynamic_receipts SET status=?,result=?,updated=? WHERE id=?')
        .run(String(result.status), JSON.stringify(value), Date.now(), id);
      return value;
    };
    let started = false;
    try {
      const result = await this.login.publicationInput(id, gesture, () => {
        update({ status: 'unknown', submitted: null, error: 'BILIBILI_RECEIPT_UNCONFIRMED', account: current.account });
        started = true;
      }, (stage, bytes) => this.saveEvidence(id, stage, bytes));
      if (result) update(result);
    } catch (error) {
      if (!started) throw error;
      update({ ...this.byId(id), ...failureDiagnostics(error) });
    }
    return this.latestPublication(false);
  }

  private async readReceipt(id: string) {
    const receipt = this.byId(id);
    if (receipt?.status !== 'accepted' || !/^[1-9]\d{0,23}$/.test(receipt.dynamicId) ||
      !/^[1-9]\d{0,19}$/.test(receipt.account?.uid) || Date.now() - (receipt.publicCheckedAt ?? 0) < 12_000)
      return receipt;
    const pending = this.publicChecks.get(id);
    if (pending) return pending;
    const check = this.checkPublicVisibility(id, receipt).finally(() => this.publicChecks.delete(id));
    this.publicChecks.set(id, check);
    return check;
  }

  private async checkPublicVisibility(id: string, receipt: any) {
    const routes = [
      { path: 'desktop/v1/feed/space?host_mid=' + receipt.account.uid, name: 'public_profile' },
      { path: 'v1/detail?id=' + receipt.dynamicId, name: 'public_detail' },
    ];
    let checked = { ...receipt, publicCheckedAt: Date.now() };
    for (const route of routes) {
      try {
        const url = 'https://api.bilibili.com/x/polymer/web-dynamic/' + route.path;
        const resource = await this.publicReader(url, 2_097_152, AbortSignal.timeout(2800));
        const payload = JSON.parse(resource.bytes.toString('utf8'));
        if (payload.code !== 0) continue;
        const item = route.name === 'public_profile'
          ? payload.data?.items?.find((item: any) => item?.id_str === receipt.dynamicId && item.visible === true)
          : payload.data?.item;
        if (item?.id_str !== receipt.dynamicId || item.visible === false) continue;
        const author = Array.isArray(item.modules) ? item.modules.find((part: any) => part?.module_author)?.module_author
          : item.modules?.module_author;
        if (String(author?.user?.mid ?? author?.mid) !== receipt.account.uid) continue;
        checked = { ...checked, status: 'confirmed', publicVerified: true, publicCheckSource: route.name,
          url: 'https://www.bilibili.com/opus/' + receipt.dynamicId };
        break;
      } catch { /* Preserve the platform's acceptance receipt if a public route cannot be read. */ }
    }
    this.ledger.prepare("UPDATE dynamic_receipts SET status=?,result=? WHERE id=? AND status='accepted'")
      .run(checked.status, JSON.stringify(checked), id);
    return checked;
  }

  private async publish(id: string, args: unknown) {
    const draft = dynamicInput(args);
    const authorizedRequest = process.env.FISH_BILIBILI_PUBLISH_REQUEST_ID;
    const publishUid = !authorizedRequest || authorizedRequest === id ? process.env.FISH_BILIBILI_PUBLISH_UID : undefined;
    const manualOnly = !!publishUid && authorizedRequest === id && process.env.FISH_BILIBILI_OPEN_ONLY === '1';
    if (publishUid !== undefined && !/^[1-9]\d{0,19}$/.test(publishUid)) throw new FishError('BILIBILI_PUBLISH_UID_INVALID');
    const fingerprint = createHash('sha256').update(JSON.stringify([publishUid ?? null, draft])).digest('hex');
    const prior = this.ledger.prepare('SELECT fingerprint,result FROM dynamic_receipts WHERE id=?').get(id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new FishError('BILIBILI_REQUEST_CONFLICT');
      return { ...JSON.parse(String(prior.result)), reused: true };
    }
    const record = (result: Record<string, unknown>) => {
      const value = { requestId: id, ...result };
      this.ledger.prepare('INSERT INTO dynamic_receipts VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,result=excluded.result,updated=excluded.updated')
        .run(id, fingerprint, String(result.status), JSON.stringify(value), Date.now());
      return value;
    };
    const inProgress = record({ status: 'preparing', submitted: false });
    try {
      const files = draft.imageIds.length ? tiebaImagePaths(this.directory, id, draft.imageIds) : [];
      const result = await this.login.compose(id, draft, files, publishUid, () => {
        const previous = this.ledger.prepare("SELECT id FROM dynamic_receipts WHERE id<>? AND fingerprint=? AND status IN ('unknown','accepted','confirmed') AND updated>=?")
          .get(id, fingerprint, Date.now() - 86400_000);
        if (previous) throw new FishError('BILIBILI_DUPLICATE_DRAFT');
        record({ status: 'unknown', submitted: null, error: 'BILIBILI_RECEIPT_UNCONFIRMED' });
      }, (stage, bytes) => this.saveEvidence(id, stage, bytes), manualOnly);
      return record(result);
    } catch (error) {
      const current = this.byId(id) ?? inProgress;
      if (current.status === 'unknown') return record({ ...current, ...failureDiagnostics(error) });
      const code = codeOf(error);
      return record({ status: 'failed', submitted: false, error: code, message: safeErrors[code] ?? '官网编辑器准备失败。', ...failureDiagnostics(error) });
    }
  }
}
