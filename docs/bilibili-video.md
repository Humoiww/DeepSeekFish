# B 站发现、备片与追剧

工作台「B 站账号」有三个标签页。账号扫码与动态发布沿用原通道。「发现与追剧」展示肥鱼的本地关注、发现记录、观影进度和 Windows 实际识别结果。「视频与探索设置」可以修改发现偏好、追剧节奏和 Windows 备片参数。

关注列表只影响肥鱼的发现偏好，记录关注/取消时间、来源和理由。启停视频功能不会改变 B 站扫码状态和动态发布。六个视频工具在主人 QQ 私聊和自主探索的工具定义保持稳定，运行时读取视频设置。关掉 Windows 以后，已经同步的文字包仍可逐幕、逐句播放。

## Worker v1 扩展

复用 [Windows 专属工作区](windows-workspace.md) 的地址、对端检查、Bearer 凭证与领取/完成路由。Worker 以 `capabilities` 声明支持的函数，按需要添加以下四项。

| 函数 | 参数 | 回执业务数据 |
| --- | --- | --- |
| `bilibili.discover` | `mode` 为 `popular`、`search`、`up_videos` 或 `video_info`。后面三种分别必填 `query`、`uid` 或 `bvid`。可选 `limit` | `{ok:true,videos:[{bvid,title,author,uid,durationSeconds,cover,description}]}` |
| `video.prepare` | `bvid`、可选 `page`（默认 1）和 `forceReprocess`。 `options` 包含下载、抽帧去重和识图设置 | `{ok:true,packSha256,packBytes}`。SHA-256 对完整 UTF-8 JSON 原始字节计算 |
| `video.pack_chunk` | `bvid`、`page`、`byteOffset`、`maxBytes`（最多 65,536） | `{ok:true,byteOffset,totalBytes,nextByteOffset,dataBase64,packSha256}`。偏移和长度均以原始字节计 |
| `video.inspect_frame` | `bvid`、`page`、`frameId` 和可选 `question` | `{ok:true,scene,screenText}` |

业务失败仍用 `{ok:false,error:{code,message}}`。长任务可向 `POST /v1/jobs/{jobId}/heartbeat` 提交 `{leaseToken,progress:{stage,done,total,message}}` 续约 60 秒。进度对象最多 4 KiB。换租约后，旧租约的进度或回执返回 HTTP 409。过期备片任务保留原租约，只能补交原回执。只读任务可重新领取。

### 文字观影包

```json
{
  "video": {"bvid":"BV1xx411c7mD","title":"示例","author":"UP 主","uid":"123","durationSeconds":8},
  "page": 1,
  "models": {"asr":"Qwen3-ASR-1.7B","vision":"Worker 实际使用的模型"},
  "stats": {"originalFrames":3,"uniqueFrames":1,"cacheHits":0,"elapsedSec":1.2},
  "frames": {"f1":{"scene":"一条鱼游过","screenText":"开场"}},
  "lines": [{"startMs":0,"endMs":8000,"frameId":"f1","text":"开场啦","sameFrameAsPrev":false}]
}
```

`lines` 按开始时间排序。没有台词的画面段用空 `text`；`frameId` 引用同包画面。模型身份与统计缺失时工作台显示未上报或留空。VPS 校验分片偏移、总长度、SHA-256 和 JSON 后保存 SQLite，原视频、帧文件、音频与图像缓存留在 Windows。默认每 15 秒检查有待处理回执的任务。没有待处理任务时不请求 Windows。

## 肥鱼工具与工作台接口

- `bilibili_discover` 发现视频并入库。Windows 不可用时，`video_info` 可走匿名公开资料。
- `bilibili_follow` 的 `action` 接受 `list`、`follow`、`unfollow`。肥鱼新增关注时填写 `uid` 和 `reason`。
- `video_prepare` 接受 `bvid`、`page?`、`forceReprocess?`。按单个分 P 计时，默认与最高上限均为 4 小时，可在 WebUI 调低。观影包同步后会显示就绪，后台备片失败的详细回执会进入肥鱼下一次探索的上下文，也可用 `video_prepare_status({jobId})` 查看。
- `video_watch_next({bvid,page?,mode?,jumpToSec?})` 仅返回当前一幕或一句，并保存断点。`video_inspect_frame({bvid,page?,frameId,question?})` 查看指定帧的细节。

肥鱼完整看过某分 P 的文字观影包后，后台会用有时间戳的台词和画面抽样提炼观影收获。旧断点只记录播放位置，消化所需的逐段覆盖从启用本功能起累计。跳转略过的段落需要补看，重新备片生成的新版本独立累计覆盖。进程重启后只处理新看完的版本。每日按香港日期最多自动消化 3 个观影包，使用共享人民币额度。值得记录的收获可用 `search_memory({query:"关键词",kind:"video"})` 回查，适合公开的独立感想可附原视频链接写进好奇心日志。

在主人 QQ 私聊与自主探索中，`video_watch_next` 实际返回片段里的转写和屏幕文字经清洗进入公域语料观察，供已有提梗流程选用。备片本身只保存观影材料。

工作台鉴权和 Tailnet 规则与现有 B 站面板一致。读取入口是 `GET /api/bilibili/videos`、`GET /api/bilibili/video-timeline` 与 `GET /api/bilibili/video-settings`。写入入口是 `POST /api/bilibili/video-follow`、`POST /api/bilibili/video-prepare`、`POST /api/bilibili/video-job` 和 `POST /api/bilibili/video-settings`。

部署更新后需重启 `deepseekfish-windows-workspace`、`deepseekfish-qq`、`deepseekfish-web` 和 `deepseekfish-tailnet`。继续使用既有 Worker 凭证和 SQLite。
