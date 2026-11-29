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
- `POST /v1/jobs/claim` 可发送 Content-Type: application/json` 与 `{"capabilities":["workspace.fs","demo.echo"]}`。空队列返回 204；空正文或缺省能力按旧 Worker 处理，可领取 `demo.echo`。响应沿用 `jobId`、`function`、`args`、`leaseToken`、`leaseExpiresAt`。
- `PUT /v1/jobs/{jobId}/completion` 接受 `{"leaseToken":"…","result":{"ok":true,…}}` 或 `{"leaseToken":"…","result":{"ok":false,"error":{"code":"already_exists","message":"…"}}}`，整个 JSON 正文上限 2 MiB。成功读文本回执可在 `result.content` 或 `result.data.content` 携带 UTF-8 原文，最多 256 KiB。队列保存回执后返回 HTTP 200，业务结果以 `result.ok` 为准。
- 60 秒租约到期后，只读任务可以被重新领取，换租约后旧回执返回 409。已领取的写入、建目录、移动、删除到期后为 `unknown`，保持原租约，允许其补交真实回执。同一租约与同一结果重交会返回原回执。
- Worker 至少每 60 秒发一次带 `workspace.fs` 能力的领取请求。模型看到的 `workerOnline` 表示最近 60 秒有兼容的领取请求。VPS 最多短等约 1.8 秒，仍未完成就返回任务 ID 和状态。

## VPS 部署

安装同名 systemd socket 与 service，并把 `deploy/deepseekfish-qq-windows-workspace.conf` 用作 QQ 服务的独立 drop-in。用 root 管理 `/etc/deepseekfish/windows-workspace/`（0700），在其中建立 `bridge.conf` 和私有 `worker-token`（0600，独立随机 32 字节的十六进制文本）。Windows 通过私有渠道配置相同令牌。

```ini
FISH_WINDOWS_WORKSPACE_BIND=<本机的 Tailscale IPv4>
FISH_WINDOWS_WORKSPACE_PEER=<Windows Worker 的 Tailscale IPv4>
FISH_WINDOWS_WORKSPACE_PORT=17865
```

状态库由 systemd 管理，Unix Socket 为 `/run/deepseekfish-windows-workspace.sock`，通过 `root:deepseekfish` 和 `0660` 控制访问。启动并启用 workspace service，确认两个端点就绪，再重启 QQ 服务使工具生效。
