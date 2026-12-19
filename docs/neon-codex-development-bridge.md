# 接入 Codex 和 Antigravity

[文档索引](README.md) · [接口参考](api.md) · [VPS 部署](vps-deployment.md)

普通 QQ 与 Web 聊天只需要已配置的模型连接。需要把开发委托交给肥鱼时，在 Linux/systemd 部署上另启开发服务和 Astra / Neon 共用的桥接器。

| 组件 | 职责 |
| --- | --- |
| 肥鱼 | 接收授权主人的需求和追问，转述实际交付结果 |
| astra龙姐 | 直连 GPT-6.3-Astra，独立长期对话。自己答疑、规划和实现主仓库业务改动 |
| Neon小猫 | 通过 Antigravity CLI 或 Gemini API 分诊，直接答复、澄清，或把规格交给 GPT-6.2-Sol。实现后审阅 diff 和验证输出 |
| Codex App Server | 在管理检出中执行改动，通过原生线程提供进度、追问和中断 |
| 开发服务与部署器 | 核对主人授权、生产基线和候选变更。审核通过后完成切换、健康检查和回执 |

WebUI 普通 Codex 提案使用本地审核；图片使用独立的 Codex 登录与张数额度。仅需要这两项时，按 [快速开始](quickstart.md#可选-codex-与图片)配置即可。

## QQ 使用

主人在 QQ 私聊中用 `astra`（大小写不限）联系 Astra，单独称呼「龙姐」不会唤起她，点名 `neon` 联系 Neon。群内仍需符合群白名单与唤醒规则。后续再点名会接续各自的对话。Sol 仅供 Neon 委派。肥鱼自行调用的 `ask_gpt` 使用独立的一次性只读会话。

肥鱼通过 `request_development` 传递 `target`、`brief` 和 `reply`。开发后台根据主人原话核对收件人。Astra 默认 `access=discuss`，只有主人明确要求交付业务改动才用 `access=implement`。无差异只回话，候选由程序独立检查白名单、构建和测试，部署状态以实际回执为准。主人私聊要求 Astra 实际使用 Windows 软件时选 `access=windows`。同一对话内由 Astra 直接调用桥接器注册的 Windows 工具，支持工作区内的脚本、GPU 作业和 Blender 等软件。VPS 保持只读，按本轮 Windows 作业回执验收，不触发主仓库发布。仅询问能力用 discuss。网站和 Worker 升级流程继续找 Neon。

### Astra 的 Windows 工作流

Codex 仅在创建线程时注册动态工具。旧线程在首次 Windows 请求时保留为历史，新线程接收近期主人消息与 Astra 的公开答复，此后继续共用这一条 Astra 对话。Astra 通过桥接器独占的 stdio 子进程续接同一个 Codex 线程，避免桌面客户端抢答工具请求。执行中的追问和打断走 QQ 或 WebUI。若共享 Codex 仍持有旧会话的写入锁，桥接器会先查验会话状态。仅当原会话空闲且最后一轮已经结束时，才从该轮分支续接，复核原会话未变化，再转存 Windows 断点并切换绑定。旧会话和原断点保留。原会话忙碌或状态不明时不启动第二份任务。每次调用都核对线程、本轮编号与权限。只有主人私聊授权的 Windows 任务能使用工具。执行中可从 WebUI 查看主人原话、Astra 回复、工具和桥接器回执。

- 用 `windows_file` 检查目录、传完整脚本，用 `windows_run` 前台执行或后台排队。CPU 最长 900 秒，GPU 最长 3600 秒。按镜头或帧段拆分更长的任务。原生轮次内没有固定步数上限。
- 用 `windows_reference` 将肥鱼默认角色图按摘要同步到工作区，遇到同名不同内容时停止。桥接账户无法读取私有覆盖目录时取安装包内的官方图。用 `windows_view_image` 回传 Windows 真实画面。单张 PNG、JPEG 或 WebP 最多 16 MiB、3200 万像素。桥接器校验源文件 SHA-256，以长边最多 1920 像素的预览送入模型。桥接器按调用编号核对 Codex 回执和预览内容摘要。并行渲染其他文件时也保留看图记录。Astra 在最终答复的 `previewPaths` 中列出本轮实际检查的成品图。桥接器在核对作业回执后逐张比对源图 SHA-256。检查后写交付脚本、复制工程不要求重复看图。回执缺失时先检查本轮完成记录，再按线程、轮次和调用编号补取。图片变化、无法读取或未确认时保留答复与路径，附画面核对提示并标为未核实。
- 成品交接只取 `previewPaths` 明确列出且本轮已确认画面、源文件摘要未变的图片。开发服务把相对路径和 SHA-256 交给 QQ 图库核对并保存原图，回执附主人私聊的 M 编号。工程、参考图和自动推断的预览不会随之入库。入库失败保留任务结论和路径，可用 `win_workspace_image` 复查。
- `windows_job` 可查进度、等待、取消或从指定偏移读取增量日志。WebUI 打断当前任务也会请求停止其仍在运行的作业。排队任务在领取前原子取消，已领取任务以 Worker 最终回执为准。
- Windows 作业提交响应中断时先按原请求键查询，确定原请求未入队才可用同一键重投。临时断线会退避重查，执行结果不明时不重复执行。Codex 轮次结束通知缺失时查询同一轮状态，缺少答复时读取该轮最后的正式答复，不重开模型轮次。
- Astra Windows 请求按任务编号和原请求摘要关联。断线或开发服务正常重启不会取消作业，明确停止仍走取消接口。客户端断线后通过 `/v1/windows-result` 接回原任务或读取落盘结果，该接口不能启动任务。桥接器先保存脱敏答复，再保存核对结果。记录保存在私有目录 `windows-results/`，启动时清理超过七天的记录。相同编号但请求内容不同会被拒绝。
- 作业提交前记录去重键，`windows_checkpoint` 另存简短里程碑。发生中断时私聊发送「astra 继续上次 Windows 任务」，先核对上次作业和输出再续作。状态不明时不会自动重投。重置 Astra 会话会断开旧断点。

WebUI「Astra / Neon」分别显示对话、执行和上线记录。重置只清除所选搭档的后续续聊绑定，保留历史记录。两个开发入口共用一个执行队列，不同时写仓库。

## 准备两个已登录的 CLI

在运行桥接的普通 Linux 用户下完成。仓库里的 systemd 模板使用 `fishops` 和 `/home/fishops/DeepSeekFish`，按你自己的用户、目录与 Node 路径调整本机副本。

1. 安装能够提供 Unix Socket 的 Codex CLI。在同一个用户下执行 `codex login`（无桌面可用 `codex login --device-auth`），再用 `codex login status` 确认。已有 app-server 时复用它；支持 daemon 子命令的 CLI 可用 `codex app-server daemon start`。用 `test -S <实际 socket 路径>` 确认端点。托管 daemon 常用 `~/.codex/app-server-control/app-server-control.sock`，显式启动的独立实例也可用 `codex app-server --listen unix:///绝对路径/文件.sock`。
2. 安装 Google Antigravity CLI，运行 `agy` 并在官方流程内登录。检查 `agy --help` 是否包含 `--json-schema`、`--settings` 和 `--conversation`。[Antigravity CLI 快速开始](https://antigravity.google/docs/getting-started?tab=cli) · [Headless 模式](https://antigravity.google/docs/cli/headless/)
3. 将 `CODEX_NATIVE_SOCKET` 指向刚确认的 socket，`AGY_BIN` 指向同一运行用户可执行的 `agy`。真实凭据由各 CLI 自己读取。Codex 的初始化和消息协议见 [官方 App Server 文档](https://learn.chatgpt.com/docs/app-server)。

桥接的 Unix Socket 具有开发委托权限，只授予可信的本机用户／服务。当前 Antigravity 集成在普通宿主用户下使用 plan 会话和非交互式命令权限，权限边界是该用户的操作系统访问范围。生产 Key、QQ 登录和贴吧 Profile 应留在各自服务的私有目录。WebUI 使用开发服务同步过来的脱敏记录。

## 启用开发桥接

前提是 [VPS 服务](vps-deployment.md)和 [OneBot](qq-onebot.md)已运行，并设置了可唯一确认的主人账号。完整 QQ 链路还需要安装固定开发服务及其部署单元。该安装器从现有 OneBot 私聊授权和主人配置核对身份。

<details>
<summary>首次安装开发服务</summary>

`scripts/development/install.py` 接受构建好的本机暂存目录。准备当前发布版本、生产基线和 Node 原生模块，再运行安装器。下面的命令在管理检出执行，要求 Linux、Python 3、C 编译器和安装所用 Node 的头文件。

```bash
export PATH="/srv/deepseekfish/app/runtime/tools/node/bin:$PATH"
export NODE_OPTIONS=--max-old-space-size=384
npm run build
node --test --test-isolation=none --test-concurrency=1 dist/tests/*.test.js

umask 077
export FISH_DEV_STAGE="$(mktemp -d /tmp/deepseekfish-dev.XXXXXX)"
python3 - <<'PY'
import hashlib
import json
import os
import runpy
import shutil
from pathlib import Path

app = Path("/srv/deepseekfish/app")
stage = Path(os.environ["FISH_DEV_STAGE"])
installer = runpy.run_path("scripts/development/install.py")
shutil.copytree("dist/src", stage / "dist/src")
for name in installer["names"]:
    if not name.startswith("dist/"):
        target = stage / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(name, target)
for name in ("install.py", "deploy.py", "trial.mjs"):
    shutil.copy2(Path("scripts/development") / name, stage / name)
shutil.copy2("package.json", stage / "package.json")
(stage / "deploy").mkdir()
for unit in installer["units"]:
    shutil.copy2(Path("deploy") / unit, stage / "deploy" / unit)
baseline = {
    name: hashlib.sha256((app / name).read_bytes()).hexdigest() if (app / name).is_file() else None
    for name in installer["names"]
}
(stage / "baseline.json").write_text(json.dumps(baseline))
PY
cc -shared -fPIC -I/srv/deepseekfish/app/runtime/tools/node/include/node \
  scripts/development/private-process.c -o "$FISH_DEV_STAGE/private-process.node"
sudo python3 "$FISH_DEV_STAGE/install.py"
```

安装器只接受首次安装，在启动前备份将被替换的文件。已有开发服务的部署进下面的启用步骤，升级时使用现有发布流程。

</details>

1. 构建并验证管理检出，将同版本代码和产物按自己的 [VPS 更新流程](vps-deployment.md)发布到应用目录。桥接单元运行该安装的 `dist/src/development/agy-bridge-server.js`。把 [`deepseekfish-agy-bridge.service`](../deploy/deepseekfish-agy-bridge.service) 和 [`deepseekfish-agy-bridge.socket`](../deploy/deepseekfish-agy-bridge.socket) 安装到本机的 systemd 单元目录。桥接工作目录应为管理检出，可写给运行桥接的普通用户。
2. 核对 socket 属主为桥接用户，属组为 `deepseekfish-development`，权限为 `0660`。然后启动监听并只读确认传输。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now deepseekfish-agy-bridge.socket
   curl --fail-with-body --unix-socket /run/deepseekfish-agy-bridge.sock http://localhost/v1/status
   ```

3. 执行 `sudo systemctl edit deepseekfish-development.service`，在 drop-in 配置后端与 socket。

   ```ini
   [Service]
   Environment=FISH_DEV_BACKEND=agy
   Environment=FISH_AGY_BRIDGE_SOCKET=/run/deepseekfish-agy-bridge.sock
   ```

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart deepseekfish-development.service
   systemctl is-active deepseekfish-agy-bridge.socket deepseekfish-development.service
   ```

4. 在主人授权的 QQ 私聊里问一条源码问题，然后在 WebUI「Astra / Neon」核对回复。纯问答应为 `reply_only`，没有 Codex 改码或上线。验证改码流程时，用一次明确授权的小改动，从同一面板核对独立构建、测试、Neon 审阅与最终安装版本。

## 常用配置与排错

| 配置 | 作用 |
| --- | --- |
| `AGY_APP_ROOT`、`AGY_STATE_DIR` | 已安装应用目录与私有桥接状态。管理检出由桥接的工作目录确定 |
| `AGY_MODEL`、`AGY_EFFORT` | 可选的 Antigravity 模型和推理级别 |
| `CODEX_NATIVE_EFFORT` | Neon 委派给 Sol 的思考强度，默认 high。Astra 使用 xhigh |
| `AGY_STAGE_TIMEOUT_MS` | 分诊／审阅的阶段超时，默认 600000 毫秒 |
| `CODEX_TURN_TIMEOUT_MS`、`AGY_MAX_CODEX_RETRIES` | 默认均为 `0`，表示不设本地 Codex 时长或返工次数上限 |
| `AGY_SITE_DIR` | 可选的独立网站检出。网站任务仅交付受允许的 `public/` 文件，GitHub 推送与 Cloudflare 发布各有回执 |

- **连接失败**：检查 socket 是否存在、运行用户与属组是否匹配，再核对两个 CLI 的登录状态。服务端错误和超时见 WebUI 的桥接活动。
- **追问与急停**：同一搭档和同一权限的后续消息可加入正在执行的轮次，其余请求排队。WebUI 可打断当前任务，或重置后续使用的主会话。
- **回执**：桥接的 `approved` 代表候选通过审阅，主仓库上线以开发服务的部署、服务健康与版本回执为准。候选只包含本轮白名单变更。
- **切回 Codex 直连**：对新任务使用 `FISH_DEV_BACKEND=codex`。需要直连已有 daemon 时，按 [直连模式](development.md)配置 `FISH_CODEX_NATIVE_SOCKET` 和 `FISH_CODEX_NATIVE_CWD`。

管理 API、请求样例和错误语义见 [接口参考](api.md)。
