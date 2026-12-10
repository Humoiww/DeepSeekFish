# Ask GPT 与技术笔记

肥鱼在授权 QQ 私聊、群聊、自主探索（包括贴吧工作流）和网页助手的工作模式中都可以查证 DeepSeekFish 的实现。开关由工作台主人管理，授权范围沿用原渠道。

- `search_tech_notes({query:"工作队列"})` 按关键词搜技术笔记。`search_tech_notes({id:"T1"})` 回读全文，`offset` 翻页。笔记有版本过期标记。无法判断源码版本时显示「版本待确认」。
- `ask_gpt({question:"后台如何领取待处理的观影任务？",topic:"观影流水线"})` 查证源码。回执带摘要、细节、相对源码路径和镜像版本。成功默认新增或更新对应技术笔记，返回 `savedNoteId`。只查不存可传 `saveNote:false`。
- `save_tech_note({topic,summary,details,files})` 手动整理技术结论。传入真实的 `id`（例如 `T1`）可修改已有笔记。笔记供所有启用渠道复用，内容应限于项目技术信息。

技术笔记用共享 SQLite 的独立表和 FTS5 trigram 搜索。它们不占常驻知识库空间。后台 Broker 离线时，工作台仍可读写笔记和设置。没有可用 Broker 的查证返回 `ASK_GPT_BROKER_UNAVAILABLE`。手工记录时若 Broker 离线，源码版本标为未确认。

## 工作台

从左侧打开「Ask GPT · 技术笔记」。笔记页支持关键词搜索、T 短号回读、分页、新增、修改和删除。设置页可选 Codex 返回的模型或输入自定义模型 ID，设置推理力度，也可留空沿用原生默认值。模型目录暂不可用时显示候选列表。

默认启用全部授权渠道、自动保存和缓存。单回合调用上限为 2（可设 1–5），每日实际查证上限为 100（可设 1–500），在香港时间零点换日。缓存命中计入回合次数，省去一次原生查证。超时默认 60 秒（15–180），答复上限默认 1800 字符（400–4000），额外答疑引导最多 600 字符。缓存按源码版本、模型、推理力度、问题和答复设置复用，可在设置页清除。测试区使用当前已保存设置，测试答案不自动记入小本本。

## 只读边界

QQ 和 WebUI 只连接独立的 `/run/deepseekfish-ask-gpt.sock`。以 fishops 身份运行的 Broker 通过现有原生 Codex 套接字使用 ChatGPT 账号，逐次创建独立临时线程，与开发桥线程隔离。

Broker 从部署源码创建版本化只读镜像，只复制 `src/`、`docs/`、`personas/`、`prompts/`、`README.md`、`package.json`，排除隐藏项、符号链接、硬链接、超过 512 KiB 的文件及运行、配置、部署、依赖和构建目录。问答时提供与问题匹配的有限源码片段和行号。线程强制只读、禁止审批，回执不符合只读约束时中止。关闭 shell、联网搜索及 MCP 等工具，不开放宿主文件读取接口。问题、可见答复、笔记和查证日志均脱敏。相对文件引用只接受允许路径，自动查证回执只列出实际提供的源码文件。

## 一次性启用

正式版本同步至 VPS 后，由维护者在安装目录运行。使用已有的原生 Codex 登录和套接字。

```sh
sudo install -m 0644 deploy/deepseekfish-ask-gpt.socket deploy/deepseekfish-ask-gpt.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now deepseekfish-ask-gpt.socket
sudo systemctl status deepseekfish-ask-gpt.socket
```

首次调用由 systemd 激活服务。套接字权限为 `0660`，属主和属组为 fishops 与 deepseekfish。模板使用 `/srv/deepseekfish/app` 的部署源码与 Node 运行时，镜像存放于服务自己的缓存目录。通过工作台「测试源码查证」检查回执，在「活动」中查阅「Ask GPT 源码查证」。
