// slug 口径与 pi-auto（extensions/pi-auto.ts:slugFor）同一份算法：
// 会话目录 →「相对 $HOME 的路径，非 [A-Za-z0-9_-] 一律压成 -」，$HOME 本身是 "home"。
// 为什么必须同源：pi-auto 用它命名 tmux 会话与 retired/<slug>.json，用户看到的 slug 也来自它；
// 网关用它把 presence.cwd 映射回 slug，才能把微信消息投到正确的在线会话。
// 2026-12-05 审计：此前这里是 path.basename() 版本（多层目录与 pi-auto 不一致），且对拍测试
// 指向已退役的 boot-agents/extensions/nightly.ts、import 失败被 catch 吞掉 ⇒ 契约从未真正校验。
// 现在由 test/router.test.mjs 直接 import pi-auto 的实现逐字对拍（拿不到就显式 skip，不假装通过）。
import os from "node:os";
import path from "node:path";

export function slugFor(cwd: string): string {
	const home = path.resolve(os.homedir());
	const abs = path.resolve(cwd);
	if (abs === home) return "home";
	const rel = abs.startsWith(`${home}${path.sep}`) ? abs.slice(home.length + 1) : abs.replace(/^\/+/, "");
	const clean = rel.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}
