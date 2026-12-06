# Changelog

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
