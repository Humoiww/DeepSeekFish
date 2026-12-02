# 测试套件遗留问题与过时测试治理方案

> 制定日期：2026-12-01
>
> 基线环境：VPS 主仓库 `/home/fishops/DeepSeekFish`（69 个 `.test.ts` / 589 用例 + 1 个 `.py` 部署单测），Windows Worker 现役 `v8`（`%USERPROFILE%\Documents\Project\fish-application` 共 6 个测试文件）。

## 0. 保护边界（执行前必读）

主仓库当前存在多项未提交的在途工作改动，**本轮最近改动的业务与测试文件必须完整保留、严禁覆盖或回退**：
- `src/agent/shared-tools.ts`、`src/exploration/state.ts`、`src/exploration/tools.ts`、`src/memory/curiosity-summary.ts`
- `tests/curiosity-summary.test.ts`、`tests/exploration-recovery.test.ts`、`tests/tool-feedback.test.ts`
- 以及主仓库其余已有的未提交改动（`AGENTS.md`、`windows-workspace`、`bilibili-video`、`budget`、`agy-bridge` 等）。

本轮只处理下文明确列出的测试缺陷、环境脆弱点、残留垃圾和 Windows 侧过时测试对齐；**不删改现有业务功能，也不触碰凭据、`.secrets/`、`worker-token` 与生产运行数据**。

---

## 1. 肥鱼机（VPS 主仓库）清理项

### P0-1：修复 `tests/test_development_deploy.py` 导入崩溃并接入测试命令
- **问题现状**：`scripts/development/deploy.py` 第 25–26 行已将 `OPTIONAL_SERVICES[1]` 扩展为 3 元组：
  `('deepseekfish-windows-workspace.service', 'deepseekfish-windows-workspace.socket', 'deepseekfish-windows-workspace-dev.socket')`。
  但 `tests/test_development_deploy.py` 第 13 行仍写成 `WINDOWS, WINDOWS_SOCKET = deploy.OPTIONAL_SERVICES[1]`，导致导入即抛 `ValueError: too many values to unpack (expected 2)`，且由于 `npm test` 未运行该文件，一直未被发现。
- **修复要求**：
  1. 更新 `tests/test_development_deploy.py`：正确解包 `WINDOWS, WINDOWS_SOCKET, WINDOWS_DEV_SOCKET = deploy.OPTIONAL_SERVICES[1]`；
  2. 补充覆盖 `deploy.release_units()` 对双 Windows socket 的真实行为：
     - 仅加载旧 `WINDOWS_SOCKET` 时只返回 `[WINDOWS_SOCKET]`；
     - 同时加载 `WINDOWS_SOCKET` 与 `WINDOWS_DEV_SOCKET` 时两者均纳入停止/恢复列表；
     - 任一已加载 socket 处于 active/enabled 时均触发服务纳入发布；
  3. 同步更新 `test_rollback_restarts_recorded_units_and_checks_them` 等断言保持清晰准确。

### P0-2：修复 `tests/linux.test.ts` 在软链 `node_modules` 检出下必挂与目录泄漏
- **问题现状**：
  1. 管理检出 `/home/fishops/DeepSeekFish/node_modules` 是指向 `/srv/deepseekfish/app/node_modules` 的软链接。`tests/linux.test.ts` 第 27、52 行把 `installation` 隐式指向 `projectRoot()`，触发 `src/codex/platform.ts:124` 的 `safePath(installation, 'node_modules')` 禁软链校验，导致 2 个用例必抛 `PATH_LINK_REJECTED`；
  2. 第 52 行先执行 `makeDir(root, 'runtime/workspace/probe-pid-' + process.pid)`，直到第 59 行才注册 `t.after(...)`；一旦第 53 行 `linuxSpec()` 抛错，清理逻辑完全不执行，目前已在 `runtime/workspace/` 和 `runtime/tmp/` 泄漏 10 对 `probe-pid-*` / `codex-probe-pid-*` 目录。
- **修复要求**：
  1. **不放松生产 `safePath` / `noLinks` 安全校验**；
  2. 在 `tests/linux.test.ts` 中解析用于测试的真实 `installation` 路径：若 `projectRoot()` 下的 `node_modules` 为软链接，则在临时目录创建一个独立无软链的隔离 fixture（或使用真实非软链的 `installation`，例如 `fs.realpathSync` 对应的真实目录作为 `installation` 参数传入 `linuxSpec(root, cwd, [], { installation })`，同时验证 `safePath` 对软链 `node_modules` 的拒绝语义仍有单测覆盖）；
  3. 确保 `cwd` 优先放在独立临时目录（或紧跟 `makeDir` 之后立即进入 `try/finally` / `t.after`，绝不因中间抛错泄漏目录）；
  4. 清理当前主仓库中残留的 `runtime/workspace/probe-pid-*` 与 `runtime/tmp/codex-probe-pid-*` 临时目录。

### P1-1：消除 `tests/agy-bridge.test.ts` 对外部 `PATH` 中 `npm` 的隐式依赖
- **问题现状**：在最小非交互 `PATH`（如 `/usr/bin:/bin`）下用内置 Node 运行测试时，`tests/agy-bridge.test.ts` 中 10 个校验用例失败并报 `spawn npm ENOENT`，原因是 `kind === 'verify'`（第 266–272 行）直接透传了不含内置 Node 目录的 `env.PATH`。
- **修复要求**：
  - 在 `tests/agy-bridge.test.ts` 的 `kind === 'verify'` 分支中，将 `path.dirname(process.execPath)` 拼到 `env.PATH` 前部（保持 `NODE_OPTIONS`、`cwd`、`node_modules` 非软链等原有断言不变），使测试在任何最小 `PATH` 下都能稳定通过。

### P1-2：修复文件权限与 Python 缓存卫生
- **修复要求**：
  1. 将 `tests/windows-dev-bridge.test.ts` 权限从 `0600` 修正为与其他测试文件一致的 `0644`；
  2. 清理 `tests/__pycache__/` 与 `scripts/development/__pycache__/`，并在 `.gitignore` 补充 `__pycache__/` 与 `*.pyc`（防止跑 Python 单测污染 `git status`）。

### P1-3：统一测试入口与消除隐式状态依赖
- **修复要求**：
  1. 对齐 `package.json` 的 `"test"` 脚本与 `src/development/agy-bridge-server.ts`：
     - Node 测试统一使用 `--test-isolation=none --test-concurrency=1`；
     - 串联运行 `python3 -m unittest tests/test_development_deploy.py`（可用 `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tests/test_development_deploy.py` 避免生成 `.pyc`）；
     - 同步检查 `src/development/agy-bridge-server.ts` 是否需要保持兼容（注意不要破坏 `tests/agy-bridge.test.ts` 对 `verify` 参数的断言）。
  2. 检查 `tests/codex-diagnostics.test.ts:36`：确保它通过当前用例自身的 `fixture()` / `prepare()` 建立 `umask` 前置条件（或独立运行时也能通过），不依赖其他测试文件的执行顺序。

### P1-4：压缩 `tests/windows-workspace.test.ts` 里的 14.5 秒硬等待
- **问题现状**：`tests/windows-workspace.test.ts:361-394` 为了测 8 秒等待上限，真实 `pause(3200)` 两次加真等 8000ms，单条用例耗时近 15 秒。
- **修复要求**：
  - 在 `src/windows-workspace/server.ts` 的 `workspaceBridge()` 选项中增加可选的 `shortWaitMs`、`interactiveVideoWaitMs`（默认值严格保持 `1800` 和 `8000`，生产行为零变化）；
  - 在 `tests/windows-workspace.test.ts` 中注入较短测试超时（例如 `shortWaitMs: 60`, `interactiveVideoWaitMs: 250`），把该用例压到 1 秒以内，仍完整验证“迟到回执同轮等到”与“超时返回 queued”两条路径。

---

## 2. Windows 侧源码与测试对齐（对齐现役 `v8`）

现役 Windows Worker 运行的是 `%LOCALAPPDATA%\DeepSeekFish\workspace-worker\releases\v8`，但原工程目录 `%USERPROFILE%\Documents\Project\fish-application` 仍停留在旧版（`dev-exec.cjs`、`video_media.py`、`worker-manage.cjs` 三文件均已漂移），导致对应单测过时：

### W-1：将 `v8` 现役三文件反向同步回原工程目录
- 从 `%LOCALAPPDATA%\DeepSeekFish\workspace-worker\releases\v8` 同步 `dev-exec.cjs`、`video_media.py`、`worker-manage.cjs` 回 `%USERPROFILE%\Documents\Project\fish-application`；
- 校验 `releases\v8` 中全部 20 个运行文件（除 `release.json`）与 `fish-application` 逐字节 SHA-256 一致；
- **严禁触碰** `.secrets/`、`.venv-video/`、`.video-tools/`、`worker-connection.json` 与 `jobs-*.sqlite`。

### W-2：更新过时测试以匹配 `v8` 实际行为
1. **`dev-worker.test.cjs`**：
   - 移除已废止的“普通命令触发 `COMMAND_NOT_APPROVED` 必须匹配 `approved-commands.json`”旧断言；
   - 改为覆盖 `v8` 真实安全边界与执行能力：
     - 允许白名单程序（`python-video`、`python`、`node`、`git`、`pwsh`）直接执行工作区 `.py`/`.mjs` 脚本与行内 `-c`/`-e`；
     - 仍严格拒绝非白名单程序、越界/重解析点 `cwd`、`.video-cache`/`.dev-jobs` 写入与 `cwd`、非法 `env` 键；
     - 验证超时控制与 `dev.cancel` 通过 Windows Job Object 清理整棵子进程树。
2. **`worker-manage.test.cjs`**：
   - 移除已废止的“stage 前必须本机预签 `trusted-releases.json` 否则报 `UNTRUSTED_RELEASE`”旧断言；
   - 改为覆盖 `v8` 全自动发版行为：
     - `stage_update` 校验 `release.json` 全部 20 个文件 SHA-256 与 `.cjs` 的 `node --check` 语法检查后，自动原子写入 `trusted-releases.json`；
     - 缺少文件、单文件 SHA-256 不匹配或存在 JS 语法错误时仍拒绝 `stage_update` 且**不得**写入 `trusted-releases.json`；
     - `apply_update` / `rollback` 仍校验 `launcherActive` 与 `checkRelease`，重名现役版本仍报 `ALREADY_CURRENT`。
3. **`video_media_test.py`**：
   - 核对并补充 `v8` 新增的 4 MiB HTTP Range 206 分段下载与细化错误码（如 `BILIBILI_MEDIA_HTTP_403`）回归用例。

### W-3：Windows 侧回归验收（无需重发线上版本）
- 在 Windows 上用 `fish-application` 目录跑通全部 `*.test.cjs` 与 `video_media_test.py`；
- 除非测试过程中发现 `v8` 现役运行代码的真实 Bug，否则**不触发 `v9` 发版**，保持现役 `v8` 在线稳定运行。

---

## 3. 本轮明确不做（P2 延后项，仅记录）

以下为历史结构整理项，**本轮不要改动**：
- `src/budget/migrate.ts` 与 `tests/pricing.test.ts` 中的一次性 CNY 迁移测试（待确认彻底不再需要旧账本迁移后再统一退役）；
- `tests/admin.test.ts` 与 `scripts/smoke-mock.mjs`（`cli.js start` 仍保留 `adminServer`）；
- `image-references.test.ts` / `image-refs.test.ts` 等历史碎片测试文件的合并；
- `src/capture/server.ts`、`src/qq/media-codec-worker.ts`、`src/qq/video-render-worker.ts` 等服务入口的新增单测（可单开专项补齐）。

---

## 4. 验收标准

1. **肥鱼机（最小 `PATH=/usr/bin:/bin` + 内置 Node）**：
   - `npm run build` 通过；
   - 全量 Node 测试（69 文件）`0 fail / 0 skipped`（特别是 `linux.test.js` 4/4 通过、`agy-bridge.test.js` 全通过）；
   - `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest -v tests/test_development_deploy.py` 全通过；
   - `runtime/workspace/` 与 `runtime/tmp/` 无新增或残留的 `probe-pid-*` 目录；
   - `tests/windows-dev-bridge.test.ts` 权限为 `0644`；
   - 本轮已有的业务/测试未提交改动完好无损，已按本机规范完成发布部署与服务健康检查。
2. **Windows 侧**：
   - `Documents\Project\fish-application` 与 `releases\v8` 的 20 个运行文件 SHA-256 完全一致；
   - 全部 `*.test.cjs` 与 `video_media_test.py` 100% 通过；
   - `winws worker status` 仍保持 `v8` 在线健康。
