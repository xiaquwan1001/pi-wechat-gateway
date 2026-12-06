# pi-wechat-gateway

> **本仓已归档（2026-12-06）**：源码与 git 历史已并入 monorepo `xiaquwan1001/pi-plugins`（路径 `pi-wechat-gateway/`），本仓只读保留。npm 包仍独立发布：`pi-wechat-gateway`。


**一条微信通道，多个 Pi 会话**，一个**独立 CLI 包**（没有 pi 扩展面：装它不需要 Pi，也不需要 pi-mailbox）。
出站：任何程序往 `outbox/` 落一个 JSON，网关是唯一发送者；入站：网关按引用/前缀路由到某个 slug，再交给
**投递适配器**——默认写 `pi-mailbox` 信箱（装了 pi-mailbox 的会话直接进上下文），也可以切成纯文件队列
（`PI_WECHAT_DELIVER=queue`，任何进程/agent 自己来拉）。

## 安装

```bash
npm i -g pi-wechat-gateway        # Node >= 22.19；无构建步骤（源码就是 .ts，Node 运行时擦类型）
pi-wechat-gateway login           # 扫码配对（第一次必须做）
pi-wechat-gateway install         # 写 systemd user 单元 + ~/.local/bin 符号链接并 enable
pi-wechat-gateway start
```

不装 systemd 也行：`pi-wechat-gateway run` 前台跑（一个账号只能有一个长轮询）。

**关于入口**：包里的 `bin` 是 `bin/pi-wechat-gateway.mjs`（薄包装器），它注册一个「擦类型」loader 再
`import ../src/main.ts`。之所以不能直接 `bin: src/main.ts`：Node 的类型剥离拒绝 node_modules 下的 `.ts`
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），`npm i -g` 后 CLI 会直接崩（`test/npm-install.test.mjs`
把 `npm pack → npm install → status` 做成了门禁）。`node src/main.ts run`（systemd 单元走的就是它）不受影响。
pi-mailbox **不是**依赖：`mailbox` 模式下它存在就投进信箱，不存在就用 `queue` 模式。

## 命令

```bash
pi-wechat-gateway status                     # 服务/心跳/凭据/投递模式+队列深度/outbox/pending（JSON）
pi-wechat-gateway send <slug> <text…> [--priority=digest|now|urgent] [--reply]
pi-wechat-gateway drain-once                 # 只跑一轮发送（排查发送失败用）
pi-wechat-gateway mcp                        # stdio MCP server（见下）
pi-wechat-gateway start|stop|restart [--wait=20]
pi-wechat-gateway login [--no-wait] | logout [--yes]
pi-wechat-gateway login-status | login-code <数字>
pi-wechat-gateway install | uninstall | run | help
```

**退出码**：`0` 成功 ／ `1` 操作失败 ／ `2` 用法错误或需要 `--yes` ／ `3` 无凭据 ／ `4` systemd 单元不可用或
第三方微信 SDK 接口不匹配（`run` 拒绝启动）。

## 入站投递：`PI_WECHAT_DELIVER`

| 值 | 行为 | 依赖 |
|---|---|---|
| `mailbox`（默认） | 路由后进 `pi-mailbox` 的 `inbox/<pid>/`；目标会话离线则落 `pending/`，上线后补投（积压消息自报年龄） | 需要 pi-mailbox 的 `presence/<pid>.json` 才能知道投给谁 |
| `queue` | 落 `<stateDir>/inbox-queue/<slug>/<到达毫秒>-<seq>.json`，含 `slug`/`text`/`sentAt`/`arrivedAt`；**不读 presence** | 无。消费方自己拉（MCP `wechat_pull`，或任何读文件的程序）；拉走 = 原子 rename 到 `inbox-queue-read/<slug>/` |

认不出来的值一律当 `mailbox`（拼错不许静默改线上行为）。`status` 的 `delivery.mode` / `delivery.queue.depth`
就是当前模式与积压深度。

## MCP server（stdio）

`pi-wechat-gateway mcp` 起一个 stdio MCP server（协议照 `@earendil-works/pi-mcp` 客户端实现，零新增依赖）：
stdout 只有换行分隔的 JSON-RPC 2.0，诊断一律进 stderr。它与 daemon 是**同一 `stateDir` 的两个进程，只通过文件协作**
（发送 = 落 outbox；拉取 = rename 队列文件），互不 import 运行时状态。

| 工具 | 参数 | 作用 |
|---|---|---|
| `wechat_send` | `slug` 或 `pid`（二选一）+ `text`，可选 `priority`/`reply` | 往 outbox 落一条，由 daemon 发出（`[slug]` 前缀） |
| `wechat_pull` | 可选 `slug`/`limit`（默认 20） | 拉 `inbox-queue` 里的入站消息并标记已读；前缀（含积压年龄）按拉取时刻算 |
| `wechat_status` | — | 与 CLI `status` 同一份 JSON 载荷 |

接进 pi 的配置片段（写进 `~/.pi/agent/mcp.json` 的 `mcpServers`，由 L0 接线）：

```json
"wechat": {
  "command": "pi-wechat-gateway",
  "args": ["mcp"],
  "env": { "PI_WECHAT_STATE": "/home/<you>/.pi/wechat", "PI_WECHAT_DELIVER": "queue" },
  "description": "微信网关：wechat_send / wechat_pull / wechat_status"
}
```

注意：`wechat_pull` 只读 `queue` 模式的队列；`mailbox` 模式下入站直接进 pi-mailbox，队列为空。

![cli](docs/demo.png)

*实机截图：`pi-wechat-gateway` 的子命令（登录/发消息/路由/服务管理都在这一个入口）。*

协议层取腾讯官方 `@tencent-weixin/openclaw-weixin`（MIT）的**纯协议模块**，不复用它的 OpenClaw 宿主层：

| 用到的 | 不用（绑 OpenClaw） |
|---|---|
| `dist/src/api/api.js`（getUpdates / sendMessage / getUploadUrl…） | `channel.js` / `monitor.js` / `process-message.js` |
| `dist/src/api/session-guard.js`（`-14` 会话失效语义） | `authorization.js` / `outbound-hooks.js` / `typing.js` |
| `dist/src/messaging/send.js`（分片/媒体/markdown） | `index.js`（OpenClaw plugin 入口） |

## 数据流

```
会话 A ──写──> ~/.pi/wechat/outbox/*.json
                        │  (网关唯一发送者：节流、免打扰、重试)
                        ▼
                   微信（[slug] 前缀）
                        │  用户回复：引用 or @slug
                        ▼
           路由：引用文本里的 [slug] > @slug > 最近一条 requiresReply > hub
                        │
                        ▼
   PI_WECHAT_DELIVER=mailbox（默认）
     ~/.pi/agent/mailbox/inbox/<pid>/*.json → pi-mailbox 扩展 → 该会话上下文
     （目标会话离线）~/.pi/wechat/pending/<ts>-<seq>-<rand>.json → 上线后补投
   PI_WECHAT_DELIVER=queue
     ~/.pi/wechat/inbox-queue/<slug>/<ts>-<seq>.json → wechat_pull / 任何读文件的程序
```

## 入站消息在会话里长什么样

前缀只有 `【微信】`（落点会话本身就是按 slug 路由出来的，正文里再带 slug 是噪音）；
**积压补投的消息自报年龄**，不会伪装成「刚说的」：

| 情况 | 投进会话的文本 |
|---|---|
| 正常（≤10 分钟） | `【微信】跑一下测试` |
| 会话离线 / 网关停机后补投（>10 分钟） | `【微信·积压 3 小时（12-04 09:00 发出）→ 先确认是否仍要执行】跑一下测试` |

- 年龄优先用消息自带的 `create_time_ms`（网关重启后 `getUpdates` 补回的历史消息靠它认年龄），
  不可信（缺失/未来/超过 14 天）才退回「收到时刻」；
- pending 里存**原始正文 + 发送时刻**，补投那一刻重算年龄：压一晚的消息一定带「积压」标记；
- 一条一个文件（旧版按 `<slug>.json` 存，同一会话离线期间的第二条会静默顶掉第一条）；
- 落在信箱里的消息带 `expiresAt`（默认 12h）：进程被杀后残留的旧消息不会被 pid 复用的新会话当「刚收到」，
  pi-mailbox 见过期就扣下并写 `~/.pi/agent/mailbox/logs/expired.log`。

环境变量：`PI_WECHAT_DELIVER`（`mailbox`｜`queue`，默认 `mailbox`）、`PI_WECHAT_STALE_AFTER_MS`（积压判定阈值，默认 600000）、
`PI_WECHAT_INBOX_TTL_MS`（信箱有效期，默认 12h，`0` = 不过期）、
`PI_WECHAT_THROTTLE_MS`（出站间隔，默认 1500）、`PI_WECHAT_POLL_TIMEOUT_MS`（长轮询超时，默认 35000）、
`PI_WECHAT_REPLY_TTL_MS`（「最近提问」路由有效期，默认 30min）。

## 出站消息格式

```json
{ "id": "…", "slug": "lobcorp-remake-rs", "cwd": "/home/xuqianhui/lobcorp-remake-rs",
  "text": "构建失败，需要你确认是否回滚", "priority": "urgent", "requiresReply": true,
  "createdAt": "2026-12-04T10:00:00.000Z" }
```

- `priority=urgent` 永远发；`now` / `digest` 在免打扰窗口（默认 **23:40–07:30**）只排队；
- 多条 `digest` 合并成一条发出（`\n---\n` 分隔）；
- `requiresReply=true` 会把该会话记为「最近提问」：用户不引用、不带前缀直接回，也回到它（TTL 30 min）；
- 发送失败重试 3 次后落 `failed/`，不丢证据。

## 日常运维（装好之后）

```bash
pi-wechat-gateway status                     # 服务/心跳/队列/凭据/在线会话/待投递（JSON）
pi-wechat-gateway start [--wait=20]          # 启动并等心跳变新鲜（旧心跳不算，见下）
pi-wechat-gateway stop
pi-wechat-gateway restart [--wait=20]
pi-wechat-gateway login [--no-wait]          # 扫码配对：停网关 → 二维码 + 链接 → 成功后自动拉起
pi-wechat-gateway logout [--yes]             # 停网关 + 删凭据与游标 + 写墓碑
pi-wechat-gateway send <slug> <text…> [--priority=digest|now|urgent] [--reply]
pi-wechat-gateway drain-once                 # 只跑一轮发送（排查发送失败用）
pi-wechat-gateway login-status | login-code <数字>   # 配对过程中的状态/验证码
pi-wechat-gateway run                        # 前台跑（systemd ExecStart）
pi-wechat-gateway install | uninstall
```

`login` 的输出形如（二维码是终端块字符，`qrcode-terminal` 渲染，手机直接扫）：

```
▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄
█ ▄▄▄▄▄ █▄▄██████▄ █▄▀█▄  ▀▄█▀█ ▄▄▄▄▄ █
...
链接：https://liteapp.weixin.qq.com/q/…?qrcode=…&bot_type=3
手机微信若要求输入数字：pi-wechat-gateway login-code <数字>
```

语义与坑：

- **`start`/`restart` 的 `--wait` 认「启动之后的新心跳」**：重启瞬间磁盘上还躺着上个进程 30 秒前的心跳，
  只判「新鲜」会假绿（已踩）。
- **`login` 先停网关**（配对期间不能有两个长轮询），成功后自动 `start`；`--no-wait` 只出二维码就返回。
  Ctrl-C 只退出本命令，配对子进程会自己超时（480s）。
- **`logout` 写墓碑 `~/.pi/wechat/credentials.cleared`**：否则 `loadConfig` 会退回去读旧插件那份
  （可能已解绑），表现是「清了却还在轮询 / 一直 `-2`」。重配成功（`login-worker` 写新凭据）自动删墓碑。
- **`start`/`restart` 先 `systemctl --user reset-failed`**：短时间内反复重启会触发 systemd 启动限流，
  单元停在 `failed`，后续 `start` 只会打一行提示（网关静默停着，微信那边就是没反应）。
- 退出码：`0` 成功 / `2` 用法错误或需要 `--yes` / `3` 无凭据 / `4` systemd 单元未安装或不可用 / `1` 操作失败。
- 单测里 **`PI_WECHAT_SYSTEMD=off`**：systemd user manager 是按用户的，不受 `HOME` 隔离，测试真调
  `systemctl` 会停掉生产网关（2026-12-04 被 `ops.test` 的 clear 用例实锤过一次）。

## 首次落地 / 切流（一次性，已完成 2026-12-04）

前置：**同一账号绝不能同时跑两个长轮询**（游标会互相踩，消息会丢）。

1. 旧插件侧 `/wechat stop`，确认没有桥在跑：`ls ~/.pi/agent/wechat-assistant/session.lock` 不存在；
2. 从 `~/.pi/agent/settings.json` 的 `packages` 移除 `npm:pi-wechat-assistant-plus`（它会把上游一起带进来）；
3. `pi-wechat-gateway install && pi-wechat-gateway login`（首次要扫码）；
4. 验证：`pi-wechat-gateway status` 里 `heartbeatFresh=true`；自己发一条消息看 `gateway.log` 的 `inbound`；
5. 回滚：`pi-wechat-gateway uninstall`，再把旧插件装回 settings、`/wechat start`。

**配对机制**：官方流程会读 stdin，所以配对跑在独立子进程里，stdin 接 `~/.pi/wechat/login.fifo`；
与 CLI 只通过 `login.{json,log,fifo}` 交换。成功后写 `~/.pi/wechat/credentials.json`（0600）并作废旧游标。

> 历史教训：iLink 的 `sendmessage` 需要会话 `context_token`，旧插件那份停在 2026-11-12，
> 于是它后期一直回 `ret=-2 prepare failed`，失败被吞进 outbox 没人发现。重新配对后即恢复。

凭据优先级：`~/.pi/wechat/credentials.json`（`PI_WECHAT_CREDENTIALS` 可改）→ 没有且**没有墓碑**时退回
旧插件的 `~/.pi/agent/wechat-assistant/credentials.json`。网关**只读**凭据，不要把凭据写进仓库或记忆（硬规则 2）。

## 已踩的坑（改代码前先看）

### 2026-12-05：积压消息被当「刚收到」投给同目录新会话

- 现象：会话重启/新开一个同 cwd 的会话后，几小时前甚至前一天的微信指令直接进上下文，
  模型照旧执行（「跑一下测试」是昨天的），人看不出这条是旧的。
- 根因三处叠加：入站只带 `【微信·<slug>】` 没有时间；pending 按 `<slug>.json` 存，离线期间的
  第二条会顶掉第一条（旧消息甚至可能不是用户最后说的那句）；残留信箱文件过期也照投。
- 修复：`create_time_ms` → 年龄 → 超 10 分钟标「积压 + 发送时刻 + 先确认」；pending 改一条一文件、
  存原始正文、补投时重算年龄；信箱消息带 `expiresAt` 由 pi-mailbox 拦住过期件。

### 2026-12-05：`Number("") === 0` → 三个环境变量默认值全变成 0

- 现象：`loadConfig()` 在**没设任何变量**时给出 `throttleMs=0`、`pollTimeoutMs=0`、`requireReplyTtlMs=0`。
- 影响：出站节流失效；长轮询没有客户端超时（连接挂了只能靠服务端）；最要命的是
  `requireReplyTtlMs=0` 让 `pendingFresh` 恒为 null —— **不引用、不带 `@slug` 的回复永远落 hub**，
  看起来就像「回了没反应」。
- 根因：`Number(process.env[name] ?? "")` 对空串给 0，`0` 又是合法值，于是把「没设」当「设成 0」。
- 修复：空串/未设 → 用默认值；显式 `0` 仍然生效（`PI_WECHAT_INBOX_TTL_MS=0` = 不过期）。
  回归门禁 `test/config.test.mjs` 三条（默认值 / 覆盖 / 空串与非法值）。

### 2026-12-04：命令行入口是符号链接 → 「是否被直接执行」判断必须 realpath

- 现象：`~/.local/bin/pi-wechat-gateway status` 什么都不输出、退出码 0。
- 根因：`path.resolve(argv[1])` 得到的是 `~/.local/bin/pi-wechat-gateway`，与 `import.meta.url` 不等，
  于是 `invokedDirectly` 为假、`main()` 根本没跑。
- 修复：`fs.realpathSync(path.resolve(argv[1]))` 再比较；import 自检仍然不执行（`main-import` 门禁在）。

### 2026-12-04：`node -e "await import('./src/main.ts')"` 起了一次真网关，空转长轮询 37 分钟

- **现象**：写 `main.ts` 后用 import 自检「模块能不能加载」，命令不返回，直到 37 分钟后被超时杀掉。
- **根因**：`main.ts` 顶层直接 `main()`，没有「是否被直接执行」守卫；import 等于执行，于是用真实凭据
  拉起了 `getUpdates` 长轮询。
- **影响核查**（三条都要看，缺一条就不能下结论）：
  `sync.json` 的 `buf` 为空（游标没推进）、`gateway.log` 无 `inbound`、`sent/` 为空，且无残留进程
  ⇒ 没有消费任何消息，也没有发出任何消息。
- **修复**：`process.argv[1]` 解析后与 `fileURLToPath(import.meta.url)` 相等才执行；并加
  `test/main-import.test.mjs` 作为回归门禁（import 必须秒退、不得写心跳/状态）。
- **规矩**：任何**有副作用入口**（长轮询、定时器、写状态、连设备）的文件，自检只能
  `node --check`/`tsc --noEmit` 或带 `--dry-run`，**不要用 import 自检**；确实要 import，先加执行守卫。

## 还没做（明确边界）

- ~~扫码登录子命令~~ 已有（`login` / `login-status` / `login-code`）；
- 图片/文件入站（出站媒体走官方 `send.js`，但本条链路目前只处理文本）；
- hub 会话（无主消息落到 `hub` slug，等 P2b 建一个专属会话）；
- 多账号（一个账号足够覆盖「单通道多会话」的需求）。
