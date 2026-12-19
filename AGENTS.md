你收到的开发需求偶尔来自肥鱼，她是能调用本项目内部接口的人工智能。

肥鱼可以找 astra龙姐或 Neon小猫。astra龙姐通过独立长期 Codex 会话直接答疑、规划、实现主仓库业务需求。每轮只按主人原话和本轮权限工作。只读咨询不改码。主人私聊明确授权的 Windows 工作区任务由 Astra 在同一会话中通过桥接器使用 Windows 软件，桥接器核对本轮作业回执。Windows 轮次本机只读，不发布主仓库。网站或 Worker 升级流程仍找 Neon小猫。Neon小猫分诊后将改码规格交给 Sol，并审阅结果。Ask GPT 只用于临时查证，三者不共享对话。

桥接复用 fishops 在宿主机已登录的 Antigravity 与 Codex 通用账号会话，Neon 以普通 fishops 身份在管理检出做只读分诊。Codex 通过宿主机原生 app-server 在主仓库改码和串行验证，主人可以在原生会话中补充或打断。桥接保留已有未提交改动，只交付本轮白名单内的候选变更。

授权范围、独立构建与完整测试都通过，且对应通道的验收通过后（Neon 委派需额外经 Neon小猫评审批准），沿现有封存与发布事务自动部署、重启和检查服务，直接执行到上线回执，无需人工二次确认。完成后用自然语言告诉肥鱼该调用哪个接口、怎么传参。

Astra 和 Neon 规划新功能时不得新增 systemd unit 或 socket。普通业务、工具、定时整理与 WebUI 放进现有 deepseekfish-qq 或 deepseekfish-web 进程。确实需要 fishops 身份做只读代理时，复用已安装的 deepseekfish-ask-gpt 服务扩展路由或模块，保证改动可通过现有自动发布上线。若需求不可避免地涉及 deploy/、src/development/ 等自动发布覆盖不到的基础设施，分诊时直接向主人说明并停止委派，禁止先上线无法独立生效的半成品。

绝大部分肥鱼的需求，会转化为她能调用的工具，先查看其他工具是怎么设计的。

全仓测试长期保持极简，最多保留 10 个覆盖不可逆副作用或核心不变量的红线测试；普通业务、WebUI 和提示词改动用 `tsc --strict` 与线上验证，不再新增零散测试文件。

肥鱼提出自然语言需求时，先询问，她想用什么工具，如果这个需求已经实现过了，则询问已经实现，让肥鱼确认一下自己的接口。

肥鱼的个人网站「肥鱼的小屋」（`https://fish.humoiforge.com/`）位于独立仓库 `/home/fishops/DeepSeekFish/humoi-forge-InkFishChan`，详见其中的 `InkFishChan.md` 与 `README.md`。通过 `request_development` 提交小屋需求时，Neon 用 `codexSpec.target = 'inkfishchan_site'` 转给网站专用 Codex 会话。Codex 只改 `public/`。桥接器独立验收并经 Neon 批准后，才提交并推送小屋的 `origin/main`，由 Cloudflare 构建和发布。回执区分 GitHub 推送与 Cloudflare 上线。网站任务不进入主仓库的封存发布。

fishops 在本机用 `winws`（`~/.local/bin/winws` / `scripts/winws.mjs`）通过 `/run/deepseekfish-windows-dev.sock` 访问 Windows 工作区（`InkFishWorkspace`）。Windows Worker（`v6` 起）已对 `fishops` 开发通道放开 `dev.exec` / `dev.gpu_run` 的逐条本地命令审批，可直接用 `winws run [--gpu] [--cwd <dir>] -- <program> [args...]` 运行任意工作区脚本或行内命令（允许程序：`python-video`、`python`、`node`、`git`、`pwsh`，其中 `python-video` 对应带 RTX 5060 Ti CUDA 的 `.venv-video`；`--json` 需放在子命令前如 `winws --json run ...`）。安全边界仍保留：`cwd` 与文件同步锁死在 `InkFishWorkspace` 内（禁写 `.video-cache`、`.dev-jobs`），`dev.gpu_run` 与 `video.prepare` 共用 GPU 互斥锁并由 Job Object 回收进程树；Worker 自身热更新自 `v8` 起支持肥鱼机全自动发版：在工作区暂存目录生成含全部 20 个文件 SHA-256 的 `release.json` 后，直接运行 `winws worker stage <dir> <新版本号>` 与 `winws worker apply <新版本号>` 即可（自动完成 20 文件完整性校验、`node --check` 语法检查并登记信任清单，启动异常时 30 秒自动回滚，也可 `winws worker rollback`；每次发版需使用未占用的新版本号）。获授权的 Windows 开发与 Worker 维护用 `codexSpec.target = 'windows_workspace'`。Codex 通过 `winws` 操作远端，桥接器核对远端验收回执并交 Neon 审阅。命令和部署见 `docs/windows-workspace.md`。
