# pi-wechat-gateway

**一条微信通道，多个 Pi 会话。** 出站：任何会话往 outbox 落一个 JSON；入站：网关路由后投进该会话的
`pi-mailbox` 信箱（`sendUserMessage`，真正进上下文）。会话不再各自持有微信桥，也就不再有「单桥单会话」的锁。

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
   ~/.pi/agent/mailbox/inbox/<pid>/*.json  →  pi-mailbox 扩展  →  该会话上下文
                        │（目标会话离线）
                        ▼
              ~/.pi/wechat/pending/<slug>.json → 上线后由 drainPending 投递
```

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

## 命令

```bash
node src/main.ts status            # 心跳 / 队列长度 / 在线会话 / 凭据来源 / 免打扰窗口
node src/main.ts run               # 前台跑（systemd 用这个）
node src/main.ts send <slug> <text…> [--priority=urgent] [--reply]
node src/main.ts drain-once        # 只跑一轮发送（不碰长轮询）
node src/main.ts check-credentials # 凭据能否解析
npm test                           # 16 项：路由/免打扰/合并/重试/pending/引用
```

## 切到网关（P2b，尚未执行）

前置：**同一账号绝不能同时跑两个长轮询**（游标会互相踩，消息会丢）。

1. 在会用微信的会话里 `/wechat stop`，并确认没有桥在跑：`ls ~/.pi/agent/wechat-assistant/session.lock` 不存在；
2. 从 `~/.pi/agent/settings.json` 的 `packages` 移除 `npm:pi-wechat-assistant-plus`（它会把上游一起带进来）；
3. `systemctl --user enable --now pi-wechat-gateway`；
4. 验证：`node src/main.ts status` 心跳里的 `pollOkAt` 在 1 分钟内；给自己发一条消息看 `gateway.log` 的 `inbound`；
5. 回滚：`systemctl --user disable --now pi-wechat-gateway`，再把旧插件装回 settings、`/wechat start`。

**扫码配对（推荐，2026-12-04 起用这条）**：

```bash
pi-wechat-gateway login          # 生成二维码链接，后台等待扫描
pi-wechat-gateway login-status   # {"stage":"qr|connected|failed", ...}
pi-wechat-gateway login-code 123456   # 手机微信要求输入数字时用
```

配对进程与 CLI 之间只通过 `~/.pi/wechat/login.{json,log,fifo}` 交换（官方流程会读 stdin，所以跑在独立子进程里，
stdin 接 FIFO）。成功后写 `~/.pi/wechat/credentials.json`（0600）并作废旧游标。
网关**优先**读这份凭据；旧插件的 `~/.pi/agent/wechat-assistant/credentials.json` 只在没有新凭据时兜底。

> 历史教训：iLink 的 `sendmessage` 需要会话 `context_token`，旧插件那份停在 2026-11-12，
> 于是它后期一直回 `ret=-2 prepare failed`，失败被吞进 outbox 没人发现。重新配对后即恢复。

凭据：默认读旧的 `~/.pi/agent/wechat-assistant/credentials.json`（`PI_WECHAT_CREDENTIALS` 可改）。
网关**只读**凭据；要重新扫码时另做（官方 `auth/login-qr.js`），不要把凭据写进仓库或记忆（硬规则 2）。

## 已踩的坑（改代码前先看）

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

- 扫码登录子命令（当前复用旧凭据；失效时日志会写 `session-expired` 并退出，不会空转）；
- 图片/文件入站（出站媒体走官方 `send.js`，但本条链路目前只处理文本）；
- hub 会话（无主消息落到 `hub` slug，等 P2b 建一个专属会话）；
- 多账号（一个账号足够覆盖「单通道多会话」的需求）。
