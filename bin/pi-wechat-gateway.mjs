#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// npm 包的 bin 入口。它只做两件事：注册「擦类型」loader，然后 import 真正的 CLI（src/main.ts）。
//
// 为什么需要这一层：本包源码是 TypeScript，靠 Node 内置的类型剥离直接跑（没有构建步骤）。但 Node 对
// node_modules 下的 .ts 明确拒绝剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），于是
// `bin: src/main.ts` 在 `npm i -g` 之后必崩（2026-12-06 实测，见 test/npm-install.test.mjs）。
// shebang 里的 --disable-warning 只压掉我们自己这次 stripTypeScriptTypes 的 ExperimentalWarning。
import { register } from "node:module";

try {
	register("./ts-strip-loader.mjs", import.meta.url);
} catch (error) {
	// 有的发行版 Node 编译时关掉了 TypeScript 支持（实测 Debian/Ubuntu 的 /usr/bin/node 22.22.1 报
	// ERR_NO_TYPESCRIPT），官方二进制与 fnm/pi 自带 Node 都有。这里只把原因说清楚，不吞掉退出码。
	if (error?.code === "ERR_NO_TYPESCRIPT" || /TypeScript support/.test(String(error?.message))) {
		console.error(
			"pi-wechat-gateway: 当前 Node 没有内置 TypeScript 支持（ERR_NO_TYPESCRIPT）。\n" +
				"请用官方 Node 构建（nodejs.org / fnm / pi 自带）运行，或在 mcp.json/unit 里把 command 指到那样的 node。\n" +
				`当前可执行文件：${process.execPath}（${process.version}）`,
		);
		process.exit(78);
	}
	throw error;
}
await import("../src/main.ts");
