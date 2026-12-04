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

## 命令（给人用）

装一次就够（写好 `~/.local/bin/pi-wechat-gateway` 符号链接 + systemd 单元并 enable）：

```bash
pi-wechat-gateway install
```

日常：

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
