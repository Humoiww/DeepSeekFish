# Windows 虚拟机 Worker 账户硬隔离与 Neon 只读收口迁移方案

> 制定日期：2026-12-01
>
> 适用环境：VPS 肥鱼机 `/home/fishops/DeepSeekFish` + Hyper-V Windows 11 家庭版虚拟机（Build 26300，RTX 5060 Ti GPU-PV，`C:` 剩余约 45.6 GB，现役 Worker `v10-bili-4h`）。

## 0. 目标与原则

在**完全保留“肥鱼机免审批 `winws run` + 全自动 `winws worker stage/apply`”丝滑开发体验**的前提下，完成两层操作系统级硬隔离：
1. **Windows 虚拟机侧（最核心）**：将 Worker 与肥鱼工作区从日常主力账户 `13408` 迁出到独立无管理员权限本地账户 `InkFishWorker`，依靠 Windows NTFS ACL 在内核层彻底阻断对 `C:\Users\13408\`（Chrome 历史/Cookie/密码、个人文档、桌面、用户级软件配置）的访问。
2. **VPS 侧（堵住野生日志间接注入入口）**：收回桥接器中**只读 Neon（`triage` / `review`）**直接连接 `/run/deepseekfish-windows-dev.sock` 执行 `winws` 的能力；保留你本机终端会话与经主人明确授权的 `windows_workspace` Codex 的完整 `winws` 权限。

### 关键前提（实测核对出的 4 个 VM 特殊坑）
1. **Windows 11 家庭版**：无 `lusrmgr.msc`/`secpol.msc` 图形界面，建用户与任务计划统一用 PowerShell 命令；使用任务计划 `LogonType Password`（自动写入批处理登录权，支持开机后台运行、不依赖 `InkFishWorker` 登录桌面）。
2. **Hyper-V GPU-PV 在 Session 0 的 CUDA 兼容性必须先测后切**：切换前不得停掉现役 `13408` Worker，必须先用 `InkFishWorker` 在后台计划任务里跑通 `gpu-probe.py` + `torch.cuda.is_available()` + `yt-dlp --version`，确认满血可用后再切换。
3. **现役运行依赖全部位于 `C:\Users\13408\`**：
   - `codex-primary-runtime\dependencies`（`node.exe`/`python.exe`/`pwsh.exe`，约 1.08 GB）；
   - `.venv-video`（约 8.1 GB，`pyvenv.cfg` 中 `home`/`executable` 指向 `C:\Users\13408\.cache\...`）；
   - `.video-tools`（约 6.6 GB，FFmpeg + Qwen3-ASR/ForcedAligner）；
   - `InkFishWorkspace`（约 641 MB）、`workspace-worker` 状态目录（约 19 MB）与 `worker-connection.json` 引用的 `tokenFile`（位于状态目录之外）。
   - 必须把公共工具链与源码迁到独立根目录 `C:\InkFishWorker\` 并更新 `pyvenv.cfg`、`launcher\settings.json` 与 `worker-connection.json`，确保 `InkFishWorker` **完全不需要访问 `C:\Users\13408\`**。
4. **磁盘空间**：`C:` 剩余约 45.6 GB，上述资产合计约 16.4 GB，支持“先完整复制并实测验证 → 确认上线稳定后再由主人决定清理旧副本”，全程零停机、可秒级回切。

---

## 1. 阶段 A：VPS 侧 Neon 分诊/评审权限收口（肥鱼机 Codex 自动完成并部署）

修改 `src/development/agy-bridge-server.ts`（及相关测试 `tests/agy-bridge.test.ts`）：
1. **物理屏蔽 Neon 访问开发通道**：
   - `agySessionSettings`（仅用于桥接器调用 Neon 的 `triage` 与 `review` 阶段）不再允许 Neon 直接操作 `/run/deepseekfish-windows-dev.sock` 或调用 `winws` 写/执行类命令；
   - 推荐用**操作系统级隔离**而非仅靠提示词：在 Linux 上用 `bwrap`（若可用）或受控包装在启动 `agy` 子进程时屏蔽 `/run/deepseekfish-windows-dev.sock`（例如将其覆盖绑定为空/不可访问路径，或从 `PATH` 移除 `~/.local/bin` 并设置无效 `FISH_WINDOWS_DEV_SOCKET=/nonexistent` + 在 `agySessionSettings` 中只允许只读命令或拒绝 `winws` 写/运行命令），同时保留 Neon 只读查阅 `/home/fishops/DeepSeekFish`、`/srv/deepseekfish/app/runtime/logs/` 和 `humoi-forge-InkFishChan` 的能力；
   - **优先采用硬边界**：若通过 `bwrap` 或隔离挂载把 `/run/deepseekfish-windows-dev.sock` 隐藏（需确保 `agy` 自身登录态、`~/.gemini`、主仓库和 `/srv/deepseekfish/app/runtime/logs/` 正常可读且网络可达），则即便 Neon 被野生日志诱导，内核也会直接拒绝连接 `dev.sock`。如果 `bwrap` 在 `agy` 场景下会影响其内部沙箱/凭证机制，则退而实现：**在 `deepseekfish-windows-workspace` 或桥接器层保留只读状态注入**——由桥接器自己在 `triage` 前执行一次只读 `winws status --json`（纯静态 JSON 摘要）附到上下文中，而 Neon 进程本身无法通过 `winws` 执行任何 `dev.exec`/`dev.gpu_run`/`dev.blob`/`workspace.fs` 写操作。
2. **保留 Codex 的完整执行能力**：
   - 仅当主人通过 `intake.ts` 明确授权，且 Neon 委派 `codexSpec.target === 'windows_workspace'`（或用户在宿主机终端亲自开 `agy`/`codex`）时，Codex 仍正常通过 `/run/deepseekfish-windows-dev.sock` 调用 `winws`。
3. **验证与部署**：
   - 补充 `tests/agy-bridge.test.ts` 用例验证 Neon 分诊阶段无法触发 Windows 写/执行操作且分诊/评审正常；
   - 跑通 `npm test`（Node 全量 + Python 部署单测）并直接部署到 `/srv/deepseekfish/app`，确认 `deepseekfish-agy-bridge.service`、`deepseekfish-web.service`、`deepseekfish-qq.service` 均健康在线。

---

## 2. 阶段 B：Windows Worker 工具链解耦与迁移脚本生成（肥鱼机 Codex 通过 `winws` 自动准备）

### B-1：代码小改并全自动发布 `v11-isolation`（完全向下兼容现役 `13408`）
检查并更新 `Documents\Project\fish-application`（与现役 `v10-bili-4h` 对齐的基础上）：
1. **`dev-common.cjs`**：
   - `resolveTools(runtime)` 优先检查 `process.env.DEEPSEEKFISH_TOOL_ROOT` 以及 `path.join(path.dirname(runtime), 'runtime-deps')` 下的 `node/bin/node.exe`、`python/python.exe`、`native/powershell/pwsh.exe`，找不到时再回退到原 `os.homedir()\.cache\codex-runtimes\codex-primary-runtime\dependencies` 和 `PATH`。
   - 支持可选环境变量 `DEEPSEEKFISH_WORKSPACE_DIR`（默认仍为 `path.join(os.homedir(), 'InkFishWorkspace')`）和 `DEEPSEEKFISH_STATE_DIR`（默认仍为 `path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'DeepSeekFish', 'workspace-worker')`）。
2. **`workspace-worker.cjs`、`video-worker.cjs`、`fish-link.cjs`、`launcher.cjs`**：
   - 核对是否存在硬编码 `C:\Users\13408` 或只支持交互桌面的假设；确保均尊重 `os.homedir()` / `LOCALAPPDATA` / `DEEPSEEKFISH_RUNTIME_ROOT` / `DEEPSEEKFISH_TOOL_ROOT`。
   - 检查 `launcher.cjs` 读取 `settings.json` 时，支持可选字段 `toolRoot`（若存在则通过环境变量 `DEEPSEEKFISH_TOOL_ROOT` 传给子进程，并用于启动 `node.exe` 自身）。
3. **测试与发版**：
   - 跑通 Windows 侧全部 `*.test.cjs` 与 `video_media_test.py`；
   - 在 `InkFishWorkspace/dev/worker-v11-isolation` 生成含全部 20 文件 SHA-256 的 `release.json`，直接通过 `winws worker stage dev/worker-v11-isolation v11-isolation` + `winws worker apply v11-isolation` 在现役 `13408` 下先平稳升级并验证上线（验证向下兼容 zero-regression，保留 `v10-bili-4h` 作为回滚版）。

### B-2：生成两个“一键管理员 PowerShell 迁移脚本”（放到 `InkFishWorkspace/dev/migrate-worker-account/`）
生成以下 2 个 UTF-8（含清晰中文提示、遇错即停 `$ErrorActionPreference = 'Stop'`、绝不打印任何 token/cookie）脚本，供主人在 Windows 管理员 PowerShell 手动执行：

1. **`1-prepare-and-probe.ps1`（零停机准备 + 3 项硬探针，绝不停掉现役 `13408` Worker）**：
   - 检查必须以管理员权限运行；检查 `C:` 剩余空间 ≥ 22 GB；
   - 创建普通标准本地用户 `InkFishWorker`（若不存在，生成随机 24 位强密码，**不加入 Administrators 组**，设密码永不过期、禁止用户改密码）；
   - 准备目标目录：
     - `C:\InkFishWorker\runtime-deps\` ← 复制 `C:\Users\13408\.cache\codex-runtimes\codex-primary-runtime\dependencies`
     - `C:\InkFishWorker\fish-application\` ← 复制 `C:\Users\13408\Documents\Project\fish-application`（含 `.venv-video`、`.video-tools`、`.secrets`），自动重写 `.venv-video\pyvenv.cfg` 中的 `home`、`executable`、`command` 指向 `C:\InkFishWorker\runtime-deps\python`
     - 初始化 `InkFishWorker` 用户配置文件目录（`C:\Users\InkFishWorker\`）
     - `C:\Users\InkFishWorker\InkFishWorkspace\` ← 复制 `C:\Users\13408\InkFishWorkspace`
     - `C:\Users\InkFishWorker\AppData\Local\DeepSeekFish\workspace-worker\` ← 复制 `releases\v11-isolation`、`trusted-releases.json`、`jobs-*.sqlite`、`worker-connection.json`、`launcher\`，并将原 `tokenFile` 安全复制到该状态目录内（`worker-token`，权限 `icacls` 锁死仅 `InkFishWorker`、`SYSTEM`、`Administrators` 可读），更新 `worker-connection.json` 的 `tokenFile` 与 `launcher\settings.json` 的 `runtimeRoot`（`C:\InkFishWorker\fish-application`）与 `toolRoot`（`C:\InkFishWorker\runtime-deps`）与 `launcher\state.json`（`current: "v11-isolation"`, `previous: null`）；
   - 设置严格 NTFS ACL：`C:\InkFishWorker\` 与 `C:\Users\InkFishWorker\` 归 `InkFishWorker` + `Administrators` + `SYSTEM` 完全控制，移除 `Users` / `Authenticated Users` 写权限；
   - **注册并执行一次性探针计划任务**（以 `InkFishWorker` + `LogonType Password` + `RunLevel Limited` 运行在 Session 0），把结果写入 `C:\InkFishWorker\probe-result.json` 并展示给主人：
     - 探针 1（**隐私隔离验证**）：尝试列举 `C:\Users\13408\AppData\Local\Google\Chrome\User Data` 与 `C:\Users\13408\Desktop` → **必须全部 `Access Denied`**；
     - 探针 2（**Hyper-V GPU-PV Session 0 验证**）：用 `C:\InkFishWorker\fish-application\.venv-video\Scripts\python.exe` 运行 `gpu-probe.py`、`torch.cuda.is_available()` 与 `python -m yt_dlp --version` → 实测 RTX 5060 Ti CUDA 在 Session 0 是否可用；
     - 探针 3（**Tailscale 桥接连通验证**）：用 `C:\InkFishWorker\runtime-deps\node\bin\node.exe` 运行 `fish-link.cjs --health` → 必须返回 HTTP 200（`ok: true`）。
   - 如果探针 2 在 Hyper-V Session 0 下报 CUDA 不可用，脚本明确输出诊断原因与备选交互会话方案，并提示**不要继续运行脚本 2**。

2. **`2-cutover.ps1`（仅在脚本 1 三项探针全部通过后运行，10 秒切换，保留旧目录可秒回切）**：
   - 再次增量同步 `C:\Users\13408\InkFishWorkspace` 最新改动到 `C:\Users\InkFishWorker\InkFishWorkspace`（避免切换窗口期丢笔记）；
   - 停止并禁用旧任务 `DeepSeekFish Windows Worker Launcher`（`13408`），确认旧 Worker 进程已退出；
   - 注册并立即启动新任务 `DeepSeekFish Windows Worker Launcher (InkFishWorker)`：
     - 主体：`InkFishWorker`，`LogonType Password`，`RunLevel Limited`；
     - 触发器：`AtStartup`（开机自动拉起，无需 `InkFishWorker` 登录桌面）+ 崩溃自动重启（每 1 分钟最多 3 次，且 `launcher.cjs` 自身也带无限退避保活）；
     - 动作：`C:\InkFishWorker\runtime-deps\node\bin\node.exe C:\Users\InkFishWorker\AppData\Local\DeepSeekFish\workspace-worker\launcher\launcher.cjs`；
   - 等待 8 秒确认新 Worker 进程以 `InkFishWorker` 身份存活且无启动报错；
   - **保留旧 `13408` 目录不删除**（并生成 `3-rollback-to-13408.ps1` 一键回切脚本），待肥鱼机验收全部绿灯稳定运行几天后再由主人手动清理旧副本腾出 ~15 GB 空间。

---

## 3. 最终验收标准（由我做独立复测）

1. **隐私硬隔离实测**：从肥鱼机运行 `winws run -- python-video` 尝试列举 `C:\Users\13408\AppData\Local\Google\Chrome` 和 `C:\Users\13408\Desktop`，操作系统内核返回 `PermissionError / Access Denied`；
2. **账户身份核实**：`winws run -- pwsh -NoProfile -Command "whoami"` 返回 `*\inkfishworker`（且非管理员）；
3. **显卡与视频能力满血**：`winws env` 识别 RTX 5060 Ti，`winws run --gpu -- python-video -c "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"` 返回 `True NVIDIA GeForce RTX 5060 Ti`；
4. **工作区同步与全自动热更完好**：`winws ls .` 看到完整 `InkFishWorkspace` 文件，`winws worker status` 显示 `launcherActive: true`、`v11-isolation` 在线；
5. **VPS 侧 Neon 收口生效**：Neon 分诊/评审仍正常读源码与日志，但不再具备直接调用 `winws` 写/执行的通道权限。
