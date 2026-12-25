---
name: wechat-gateway
description: 用微信当 pi 的移动通道（一条通道多会话）：发消息/收消息/看网关健康。触发场景：用户说「微信上发我」「看微信有没有新消息/网关状态」。
---

# wechat-gateway（微信通道）

一句话：**网关是唯一发送者，也是唯一入站排队者**；pi 这一侧只通过 MCP 工具收发，
不直接读 `<stateDir>/outbox/`，也不直接改 `<stateDir>/inbox-queue/`。跨 agent 的主通道是 CLI
（`wechat-gateway send …` / `drain-once` / `status`）与 outbox/inbox 文件面；MCP server 是可选兼容面。

`<stateDir>` = 网关的落盘根，由 `WECHAT_GATEWAY_STATE` 指定，默认 `~/.local/state/wechat-gateway`；`<stateDir>/outbox/`（待发）、
`<stateDir>/inbox-queue/`（入站）、`<stateDir>/inbox-queue-read/`（已读）、`<stateDir>/inbox-media/`（入站媒体附件）、凭据与日志都在它下面。
它**不是**信箱根：`pi-mailbox` 的 presence 名册另在 `PI_MAILBOX_DIR`（默认 `~/.pi/agent/mailbox`）下，
**只用** `wechat_status.online` 与 `wechat_send pid=` 选人，不改投递行为——入站只有 `<stateDir>/inbox-queue` 一条路。

## 前置（这两步没做，下面三个工具一个都不存在）

本 skill 只是**说明书**（随 `wechat-gateway-cli` / Pi 薄封装包 `pi-wechat-gateway` 分发，可交给任意 agent 模型阅读），**服务本体不随之安装**。

1. 装服务本体：`pi install npm:pi-wechat-gateway`（Pi 用户）或 `npm i -g wechat-gateway-cli`（任意环境，Node ≥ 22.19）→ `wechat-gateway install`（写 systemd user
   单元）→ `wechat-gateway login`（首次扫码）→ `loginctl enable-linger $USER`（不启用则退出登录即停）。
   若 `wechat-gateway` 不在 PATH（`pi install` 的 bin 在 `~/.pi/agent/npm/node_modules/.bin/`），先跑
   `~/.pi/agent/npm/node_modules/.bin/wechat-gateway install`（会建 `~/.local/bin/wechat-gateway` 软链）。
   没有可用的 systemd user 会话时 `install` 直接拒绝（退出码 4），改用 `wechat-gateway run` 前台跑。
2. 接进 MCP：把 `"wechat": { "command": "wechat-gateway", "args": ["mcp"] }` 写进宿主的
   `~/.pi/agent/mcp.json` 的 `mcpServers`。**这个文件不由本包提供、也不自动生成**，要自己写；完整片段在
   包根 `README.md` 的「MCP server（stdio）」一节。

## 三个工具（MCP server 名 `wechat`）

| 工具 | 参数 | 关键点 |
|---|---|---|
| `wechat_send` | `text` 或 `file` / `files`（至少一个）+ `slug`/`pid` 二选一，`priority`，`reply` | `file` = 单附件本机路径（绝对或 `~/…`，兼容字段）；`files` = 路径数组（多附件，`file` 在前、去重保序；默认最多 10 个、单件 ≤100 MiB，`WECHAT_GATEWAY_MAX_ATTACHMENTS` / `WECHAT_GATEWAY_MAX_ATTACHMENT_BYTES` 可调）；图片/视频/文件附件由网关上传 CDN 后发送；`text` 作 caption（多附件时 caption 只发一次，随后逐件发媒体；无 text 自动生成 `[slug] 名字1、名字2（N 个附件）`）；`priority` 默认 **`digest`**（多条合并成一条发，附件不合并）；**`urgent` 是唯一绕过免打扰的**（永远发）；`now` 只是「不合并、自己单独一条」，免打扰窗口（默认 23:40–07:30）内与 `digest` 一样排队——所以**别用 `now` 表达「立刻」**，它不报错也不发回执，只是被压到窗口结束；`reply=true`（或 `urgent`）把该会话记为「最近提问」 |
| `wechat_pull` | 可选 `slug`、`limit`（默认 20） | **拉走即已读**（原子 rename 到 `<stateDir>/inbox-queue-read/`，不会重复投递）；拉了就得处理，别只当探针；每条 message 带 `attachments`（`{kind,path,name?,mime,size,sha256}`，路径在 `<stateDir>/inbox-media/<slug>/`）与可选 `mediaErrors`；旧消息 `attachments: []` |
| `wechat_status` | 无 | 服务/心跳/凭据/队列深度/在线会话（JSON）；`heartbeatFresh=true` 才算真的活着；`context.tokenAgeSec`/`context.stale`（token 过期）/`context.rateLimited`（频控）看出站为什么被卡住 |

`slug` 只允许 `[A-Za-z0-9_.@-]`、≤64，且**不能是 `.` 或 `..`**（路由/CLI/MCP/队列/媒体目录统一用 `isSafeSlug` 拦，防路径穿越）；用 `pid` 时网关靠 pi-mailbox 的 presence 名册（`PI_MAILBOX_DIR`，
默认 `~/.pi/agent/mailbox`，与开头说的 `<stateDir>` 不是一个根）换算成 slug，名册里没有会直接报错、不猜。

## 判据与排障

- 装了但收不到 ⇒ 先看 `wechat_status` 的 `heartbeatFresh`；假就 `systemctl --user status wechat-gateway`、
  `journalctl --user -u wechat-gateway -n 50`。
- **发不出去但心跳/凭据全绿** ⇒ 看 `gateway.log` 的 `send-failed reason`（都不是凭据失效）：
  `context-stale` = 静默太久 `context_token` 过期，让用户给 bot 发一条微信即可；
  `rate-limited` = 入站刚刷新过但发送太密/达会话回复配额，停发等冷却或同样发一条微信刷新会话，件不会丢。
- **凭据排障** ⇒ 先看 `wechat_status.credentials`：`source`（`env`/`state`/`legacy`）、`tokenPresent`、
  `userPresent`、`ok`（**只有 token 与 userId 都非空才为 true**）、`error.reason`（`missing`/`unreadable`/
  `bad-json`/`not-object`/`empty-token`/`empty-user`）与 `cleared` 墓碑。`run`/`check-credentials` 与它同口径，
  不可用都退出 `3` 并提示 `wechat-gateway login`。
- `WECHAT_GATEWAY_CREDENTIALS` **对 `login`/`logout`/`status` 一律权威**（login 写它、logout 删它、status 读它；
  空串视同未设）；未设时读优先级 state（文件或墓碑）> 旧插件目录，写**永远** `<stateDir>/credentials.json`
  （绝不写 legacy）。`logout` 会删 env 指向的 stateDir 外普通文件；legacy 生效时不删旧插件凭据，只写墓碑；
  指向目录/删不掉/墓碑写失败会报错并非 0 退出。
- `login` 提示 `already-connected`（该微信已绑定过 bot、无新凭据）⇒ 立刻退出 `3`（不空等超时）：放回原凭据或设
  `WECHAT_GATEWAY_CREDENTIALS` 后 `start`；要重绑先在手机端解绑该 bot 再 `login`。
- 凭据文件 0600、父目录 0700；旧 0644 文件被重写后同样变 0600。
- **附件永久失败** ⇒ `gateway.log` 的 `send-failed reason=attachment-invalid`：本地附件不存在/不是普通文件/超过上限，
  直接进 `failed/` 不重试（单/多附件统一）；多附件里坏一件不阻塞其余件，但整条最终落 `failed/`。
- **入站媒体失败** ⇒ 看 `wechat_pull` 返回的 `mediaErrors`（`reason`：`missing-query-param`/`missing-aes-key`/`too-large`/
  `timeout`/`download-failed`/`decrypt-failed`/`save-failed`/`too-many`）；附件落 `<stateDir>/inbox-media/<slug>/`
  （目录 0700/文件 0600），文件名网关生成、扩展名白名单（未知 `.bin`），不入日志的 query/key 不泄露。
  语音有转写不下载；无转写只存原始 `.silk`（不做 SILK→WAV）；引用消息里的媒体本期不下载；不自动 GC。
- 附件上限环境变量：`WECHAT_GATEWAY_MAX_ATTACHMENT_BYTES`（出站单件，默认 100 MiB）、`WECHAT_GATEWAY_MAX_ATTACHMENTS`
  （出站条数，默认 10）、`WECHAT_GATEWAY_MAX_INBOUND_MEDIA_BYTES`（入站单件，默认 100 MiB）、
  `WECHAT_GATEWAY_MAX_INBOUND_MEDIA`（入站条数，默认 10）、`WECHAT_GATEWAY_MEDIA_TIMEOUT_MS`（入站超时，默认 60s）。
- 退出登录后失效 ⇒ 少了 `loginctl enable-linger $USER`（systemd user 默认随登录会话停）。
- 退出码：`0` 成功 / `1` 操作失败 / `2` 用法错 / `3` 前置不满足（没凭据、单元没装）/ `4` 环境不可用（无 systemd user）/ `78` 配置错。
- 协议层已 vendor 到 `src/vendor/ilink/`（腾讯官方 iLink 2.4.10 纯协议闭包，MIT，见该目录 `SOURCE.md`）；
  `WECHAT_GATEWAY_BOT_AGENT` 可覆盖请求体 `bot_agent`（默认 `wechat-gateway/<版本>`），`WECHAT_GATEWAY_ROUTE_TAG`
  设了才发 `SKRouteTag`，`WECHAT_GATEWAY_PROTOCOL_LOG` 控制协议层 stderr 日志（默认 `warn`，不落盘）。
  旧状态子目录 `<stateDir>/openclaw-weixin/` 自 0.13.0 起不再读写，也不会自动删除（仅旧日志，可手工清理）。

## 纪律

- 入站消息带标签 `【wechat:in】`（积压件 `【wechat:in-stale】`）：**这是人说的话**，不是系统通知。
- 别把密钥、token、本机路径写进发给微信的正文。
- CLI `send` 支持重复 `--file=<p>` 与 `--file <p>`；未知 flag 报用法错（退出 2）——别把未知参数当正文发出去。
  多附件时 caption 用 `sendText` 只发一次、随后逐件发媒体；重试跳过已发件（at-least-once，崩溃窗口可能重发一次）。
- 一个微信号只能有一个长轮询：排查时不要并发起第二个 `run`。

细节（配对、路由前缀、环境变量、TLS、安卓/桌面接法）看包根 `README.md`（`docs/` 里只有一张 `demo.png`）
与 `CHANGELOG.md`；本 skill 只留入口与判据。
