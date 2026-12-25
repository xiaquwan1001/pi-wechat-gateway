# Changelog

> 更早的 0.1–0.4 独立实现历史保存在本仓 git 历史与 `xiaquwan1001/pi-plugins`；0.5–0.13 来自 pi-plugins monorepo。
> 实现仓现为 `xiaquwan1001/wechat-gateway`（npm `wechat-gateway-cli`）。

## 0.14.4 — 2026-12-25（恢复为 Pi 薄封装入口）

- 撤销 npm deprecated，重新发布为**薄封装**：`dependencies` 只指向 `wechat-gateway-cli`，不含任何实现源码/vendor。
- `bin` 转发到依赖包实现：`wechat-gateway` / `wechat-send` / `notify-wechat`，并保留旧别名 `pi-wechat-gateway`；
  子进程退出码与信号原样透传。
- 声明 `pi.skills: ["./skills"]` 与 `pi-package` keyword：`pi install npm:pi-wechat-gateway` 同时拿到 skill 与 CLI 依赖。
- 测试：`npm pack → 解包安装 → .bin 转发`（含退出码/未知子命令/缺失依赖阴性对照）、skill 与实现包逐字对拍、
  tarball 仅含薄封装文件（防实现源码回流）。
