// 与 boot-agents/extensions/nightly.ts 的 slugFor 同一口径（跨包契约：两侧输出必须逐字一致，由 test/slug.test.mjs 对拍）。
import os from "node:os";
import path from "node:path";

export function slugFor(cwd: string): string {
	const home = os.homedir();
	if (path.resolve(cwd) === path.resolve(home)) return "home";
	const base = path.basename(path.resolve(cwd)) || "root";
	const clean = base.replace(/[^\w.@-]+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}
