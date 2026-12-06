# Changelog

## 0.4.0 — 2026-12-06

- **投递适配器（解耦 pi-mailbox）**：新增 `src/deliver.ts`，入站落点由 `PI_WECHAT_DELIVER` 决定。
  `mailbox`（默认，线上 systemd 服务不变：在线进 `inbox/<pid>/`、离线落 `pending/`）；
  `queue` 落 `<stateDir>/inbox-queue/<slug>/<到达毫秒>-<seq>.json`（`slug`/`text`/`sentAt`/`arrivedAt`），
  **不读 presence**，消费方拉走 = 原子 rename 到 `inbox-queue-read/<slug>/`。认不出的值一律当 `mailbox`。
- `status` 增加 `delivery: { mode, queue: { depth, slugs[] } }`；`status` 载荷抽到 `src/status.ts`，
  CLI 与 MCP 共用同一份，不再各说一套。
- **stdio MCP server**：`pi-wechat-gateway mcp`，工具 `wechat_send` / `wechat_pull` / `wechat_status`。
  协议照 `@earendil-works/pi-mcp@1.8.0` 客户端实现：换行分隔 JSON-RPC 2.0、`initialize` 回客户端
  `SUPPORTED_PROTOCOL_VERSIONS` 里的版本、`tools/list` 带 `inputSchema`、`tools/call` 回 `{content:[...]}`、
  `ping` 回 `{}`；零新增依赖。与 daemon 只通过 `stateDir` 里的文件协作（发送落 outbox，拉取 rename 队列）。
- **独立 CLI 包 / 打包可安装性**：`bin` 从 `src/main.ts` 改为 `bin/pi-wechat-gateway.mjs`（薄包装器：
  `register()` + `stripTypeScriptTypes()` 擦类型后 import 源码）。原因实测：Node 拒绝剥离 node_modules 下的
  `.ts`（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），原 bin 在 `npm i -g` 后必崩；仓库内
  `node src/main.ts run`（systemd unit）与 `~/.local/bin` 软链路径不受影响。包装器 shebang 用
  `--disable-warning=ExperimentalWarning` 定向压掉那一条警告（不用全局屏蔽）。`files` 补 `bin`/`docs`，
  `keywords` 补 `mcp`/`cli`；`check` 脚本加包装器语法检查。
- **运行环境要求**：包装器依赖 `node:module` 的 `stripTypeScriptTypes`，需要带 TypeScript 支持的 Node 构建
  （官方二进制 / fnm / pi 自带都行；实测 Debian/Ubuntu 发行版 `/usr/bin/node` 22.22.1 报 `ERR_NO_TYPESCRIPT`）。
  遇到这种 Node 时包装器直接打出可执行文件与版本并 `exit 78`，不再抛无头异常。systemd unit 增加
  `PI_WECHAT_DELIVER=queue`（入站进队列，由 `wechat_pull` 拉取）。
- README：npm 安装（含入口说明）、命令/退出码、`PI_WECHAT_DELIVER` 两种模式对照、MCP 工具表与
  `mcp.json` 接线片段。
- 测试 53 → 73 条：新增 `test/deliver.test.mjs`（7）、`test/mcp.test.mjs`（10，含用 pi 客户端自己的
  `McpClient` + `StdioTransport` 打通握手）、`test/npm-install.test.mjs`（2：真实
  `npm pack → npm install → .bin/… status`＋MCP 握手；以及「systemd unit 仍指 src/main.ts」的零变更门禁），
  `config`/`ops` 各补默认模式与 status 的断言。

## 0.3.2 — 2026-12-06

- **发送返回体形状校验**：`realDeps.sendText` 调完第三方 `sendMessageWeixin` 后要求返回
  `{ messageId: string }`（上游契约），结构变了当 `send-failed` 抛出，而不是把 `undefined` 当成功。
  校验抽成纯函数 `assertSendResult`，新增 5 条断言。
- 新增 `.github/workflows/ci.yml`（install + `npm run validate`）；CI 固定 `TZ=Asia/Shanghai`（用例断言本地时间格式，UTC runner 上 5 条红）。

## 0.3.1 — 2026-12-05

- **响亮失败**：`run` / `drain-once` 在第三方微信 SDK 的接口与锁定版本不匹配时**拒绝启动**——
  stderr 列出缺的符号（`getUpdates` / `sendMessageWeixin` / `notifyStart` / `notifyStop`）与回锁定版本的命令，
  退出码 **4**（此前是一边 `poll-failed` 退避一边静默收不到消息）。依赖由 `^2.4.10` 收紧为精确 `2.4.10`，
  `npm run validate` 加一条 import 冒烟。

## 0.3.0 — 2026-12-05

- **slug 口径与 pi-auto 统一**：`src/slug.ts` 从 `path.basename()` 改为「相对 $HOME 的路径，
  非 `[A-Za-z0-9_-]` 压成 `-`」（与 pi-auto `extensions/pi-auto.ts:slugFor` 同一份算法）。
  影响：`$HOME` 下第一层目录的 slug 不变（`~/y700-elden` → `y700-elden`），
  多层/`$HOME` 外的目录从「只取最后一段」变成完整相对路径（`/tmp/a/b`：`b` → `tmp-a-b`）。
  为什么要改：pi-auto 用这个 slug 命名 tmux 会话与 `retired/<slug>.json`，用户看到的也是它；
  两边不一致会让网关把消息投到错的会话（或找不到会话）。
- 跨包对拍测试重写：直接 import pi-auto 的实现逐字比对，拿不到时**显式 skip**。
  此前对拍对象是已退役的 `boot-agents/extensions/nightly.ts`，`import` 失败被 `catch {}` 吞掉
  ⇒ 测试名写着「同口径」但从未真正比对（2026-12-05 插件质量审计）。
- 测试夹具改用 `$HOME` 下目录（slug 语义如此），45 条全绿。

## 0.2.1

- 换绑/多账号：游标归属判定、`credentials clear` 墓碑、换 bot 后丢弃旧 context token。

## 0.2.0

- 一条微信通道多会话：引用 `>[slug]` > `@slug` > 最近提问 > hub 路由；出站 outbox（节流/免打扰/
  失败重试）、入站 pi-mailbox 投递（前缀 `【微信】`、积压自报年龄、`expiresAt`）；单实例 systemd 服务。
