# Windows 专属工作区

肥鱼在主人 QQ 私聊和自主探索中可以直接调用五个原生工具。工具定义和顺序不随 Windows 在线状态变化。

| 工具 | 参数 |
| --- | --- |
| `win_workspace_list` | `op` 为 `info`、`list` 或 `stat`，`path` 默认 `.` |
| `win_workspace_read` | `path`，可选 `offset` 和 `maxChars`，偏移按 Unicode 字符计算，默认及上限 7,000 字符 |
| `win_workspace_write` | `path`、`content`、`mode` 均必填。模式为 `create`、`overwrite` 或 `append` |
| `win_workspace_manage` | `op` 为 `mkdir`、`move` 或 `delete`。必填 `path`，仅 `move` 必填 `destination` |
| `win_workspace_job_status` | `jobId`，在 VPS 查询已有回执 |

Windows Worker 固定使用 InkFishWorkspace 根目录，校验真实路径及链接边界。移动不覆盖目标，删除仅处理文件或空目录。VPS 保存待执行的文本参数和回执，工具实际读到的分页内容仍受项目私有活动记录规则管理。

## Windows Worker 协议

只访问配置的 Tailscale 地址，携带 `Authorization: Bearer <生产 Worker Token>`。服务同时核对 TCP 对端地址。Worker 的凭证不传给肥鱼。生产内网地址和端口由 `bridge.conf` 指定。

- `GET /v1/health` 返回 `ok: true` 和 `protocolVersion: 1`。
- `POST /v1/jobs/claim` 使用 `Content-Type: application/json`。旧 Worker 可以只发 `{"capabilities":["workspace.fs","demo.echo"]}`，省略两组能力时仍可领取 `demo.echo`。空队列返回 204。响应沿用 `jobId`、`function`、`args`、`leaseToken`、`leaseExpiresAt`。
- 多车道 Worker 用 `supportedCapabilities` 报告完整能力，用 `capabilities` 报告本次可以领取的能力。两组数组各最多 64 项，可附带 4 KiB 以内的 `workerInfo` JSON 对象。GPU 忙时，从 `capabilities` 省略 `dev.gpu_run`，并继续在 `supportedCapabilities` 声明它。旧 Worker 的 `capabilities` 同时用于在线判断和领取。
- `PUT /v1/jobs/{jobId}/completion` 接受 `{"leaseToken":"…","result":{"ok":true,…}}` 或 `{"leaseToken":"…","result":{"ok":false,"error":{"code":"already_exists","message":"…"}}}`，整个 JSON 正文上限 2 MiB。成功读文本回执可在 `result.content` 或 `result.data.content` 携带 UTF-8 原文，最多 256 KiB。队列保存回执后返回 HTTP 200，业务结果以 `result.ok` 为准。
- 60 秒租约到期后，只读任务可以被重新领取，换租约后旧回执返回 409。已领取的写入、建目录、移动、删除到期后为 `unknown`，保持原租约，允许其补交真实回执。同一租约与同一结果重交会返回原回执。
- Worker 至少每 60 秒发一次包含 `workspace.fs` 支持声明的领取请求。模型看到的 `workerOnline` 表示最近 60 秒有兼容的领取请求。QQ 文件调用最多短等约 1.8 秒，仍未完成就返回任务 ID 和状态。

## VPS 部署

安装同名 systemd socket 与 service，并把 `deploy/deepseekfish-qq-windows-workspace.conf` 用作 QQ 服务的独立 drop-in。用 root 管理 `/etc/deepseekfish/windows-workspace/`（0700），在其中建立 `bridge.conf` 和私有 `worker-token`（0600，独立随机 32 字节的十六进制文本）。Windows 通过私有渠道配置相同令牌。

```ini
FISH_WINDOWS_WORKSPACE_BIND=<本机的 Tailscale IPv4>
FISH_WINDOWS_WORKSPACE_PEER=<Windows Worker 的 Tailscale IPv4>
FISH_WINDOWS_WORKSPACE_PORT=17865
```

状态库由 systemd 管理。QQ 使用 `/run/deepseekfish-windows-workspace.sock`（`root:deepseekfish 0660`），开发使用 `/run/deepseekfish-windows-dev.sock`（`root:fishops 0660`）。两个 socket 由同一个服务按 `qq` 和 `dev` 描述符名接收。单 socket 老环境可继续使用 QQ 接口。

双 socket 安装需要先发布对应的编译产物。在主仓库根目录执行下面的命令。首次增加开发 socket 时，先停止旧的工作区桥和激活 socket，确保 systemd 将两个描述符一起交给新进程。

```bash
sudo install -o root -g root -m 0644 \
  deploy/deepseekfish-windows-workspace.socket \
  deploy/deepseekfish-windows-workspace-dev.socket \
  deploy/deepseekfish-windows-workspace.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl stop deepseekfish-windows-workspace.socket deepseekfish-windows-workspace.service
sudo systemctl enable --now deepseekfish-windows-workspace-dev.socket
sudo systemctl restart deepseekfish-windows-workspace.service
install -d ~/.local/bin
install -m 0755 scripts/winws ~/.local/bin/winws
winws status
winws ls .
```

已装双 socket 的主机在更新配置时，应将开发 socket 也加入停止命令。发布器会在自动发布事务中识别已安装的开发 socket，并一起停止、恢复和健康检查。

## fishops 开发通道

开发 socket 固定使用 `dev:fishops`。`GET /v1/status` 显示 Worker 的支持能力、当前领取能力和开发任务进度。`POST /v1/dev/submit` 用 64 位小写十六进制 `requestId` 去重，默认短等 1.8 秒。`POST /v1/dev/status` 和 `POST /v1/dev/jobs` 可继续查回执。`status: "succeeded"` 表示已收到回执，业务成功由 `result.ok` 判断。

| 命令 | 用途 |
| --- | --- |
| `winws status`、`winws env`、`winws jobs [--limit N]`、`winws job <jobId>` | 查看能力、环境与任务回执 |
| `winws ls [path]`、`winws stat <path>`、`winws read <path>` | 列目录、查看元数据和读取文本 |
| `winws write <path> [--mode overwrite\|create\|append] [--file <local>]` | 从本地文件或标准输入写 UTF-8 文本 |
| `winws mkdir <path>`、`winws mv <src> <dst>`、`winws rm <path>` | 管理文件与目录 |
| `winws pull <remote> <local>`、`winws push <local> <remote> [--mode overwrite\|create]` | 分片传输二进制文件并核对 SHA-256 |
| `winws sync <localDir> <remoteDir> [--dry-run] [--delete]` | 按 SHA-256 增量上传。`--delete` 同步移除远端多余内容，保留排除的文件 |
| `winws run [--gpu] [--cwd <dir>] [--timeout <sec>] [--env K=V] [--no-wait] -- <program> [args...]` | 执行 CPU/GPU 任务，输出实时日志和进程退出码。Ctrl+C 和 SIGTERM 提交远端取消 |
| `winws logs <jobId> [--follow]`、`winws cancel <jobId> [--reason "..."]` | 读取开发任务日志和取消任务 |
| `winws worker status`、`winws worker stage <remoteSourceDir> <version>`、`winws worker apply <version>`、`winws worker rollback` | 查看 Worker 状态、暂存版本、应用或回滚 |

每条命令支持 `--json`。`run --json` 把实时文本写到 stderr，把最终回执写到 stdout。`logs --json` 逐行输出带字节偏移和 Base64 数据的 JSON。`FISH_WINDOWS_DEV_SOCKET` 可指定测试 socket。同步排除 `.git`、`node_modules`、`__pycache__`、`.venv*`、`.env*` 和 Worker 保留目录。

开发任务沿用 `workspace.fs`，另提供 `dev.blob`、`dev.env`、`dev.exec`、`dev.gpu_run`、`dev.logs`、`dev.cancel`、`worker.manage`。二进制上传上限 64 MiB，单块上限 256 KiB。`dev.blob stat` 返回文件字节数和 `sha256`，`write_start` 返回 `uploadId`。二进制分片以 `dataBase64` 返回。日志返回 `text`，可附 `dataBase64`，按 `nextByteOffset` 继续读取。执行结果附 `exitCode`，日志缺失时可输出回执中的 `tail`。Windows Worker 需声明对应能力才会领取这些作业。CPU/GPU 只可选择 `python-video`、`python`、`node`、`git` 或 `pwsh`。Worker 负责在运行前校验实际路径、阻止重解析点越界、按参数数组启动进程，并在取消时终止进程树。

Neon 对获授权的远端开发使用 `codexSpec.target = 'windows_workspace'`。Codex 在临时目录准备素材，用 `winws` 操作 Windows，并提交当轮验收任务 ID。桥接器核对实际回执后交 Neon 审阅，交付走 Windows 任务回执。
