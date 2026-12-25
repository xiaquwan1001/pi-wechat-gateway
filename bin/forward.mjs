// 转发到 wechat-gateway-cli 的实现入口；本包不含实现，只负责让 `pi install`/npm 装的 bin 有一个稳定名字。
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const TARGETS = {
	"wechat-gateway": { script: "bin/wechat-gateway.mjs" },
	"wechat-send": { script: "wechat-send" },
	"notify-wechat": { script: "notify-wechat" },
};

/** 解析依赖包根：exports "." 指向 src/main.ts，因此向上两级即包根（不依赖 package.json 子路径导出）。 */
export function resolveImplementationRoot() {
	const require = createRequire(import.meta.url);
	const entry = require.resolve("wechat-gateway-cli");
	const root = path.resolve(path.dirname(entry), "..");
	const manifestPath = path.join(root, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(`无法读取 wechat-gateway-cli 的 package.json（${manifestPath}）：${error.message}`);
	}
	if (manifest.name !== "wechat-gateway-cli") {
		throw new Error(`解析到的依赖不是 wechat-gateway-cli：${manifest.name}（${manifestPath}）`);
	}
	return root;
}

export function forward(name, argv = process.argv.slice(2)) {
	const target = TARGETS[name];
	if (!target) {
		console.error(`pi-wechat-gateway: 未知转发目标 ${JSON.stringify(name)}`);
		process.exit(1);
	}
	let root;
	try {
		root = resolveImplementationRoot();
	} catch (error) {
		console.error(`pi-wechat-gateway: 找不到实现包 wechat-gateway-cli（请重新安装本包）：${error.message}`);
		process.exit(1);
	}
	const script = path.join(root, target.script);
	if (!fs.existsSync(script)) {
		console.error(`pi-wechat-gateway: wechat-gateway-cli 缺少入口文件 ${script}`);
		process.exit(1);
	}
	// 实现包的 bin 靠 Node 类型剥离跑 .ts，入口 shebang 里带 --disable-warning=ExperimentalWarning；
	// 由我们 spawn 时显式传同一个 flag，避免 node_modules 下的 .ts 警告污染输出。
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...argv], {
		stdio: "inherit",
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			if (child.exitCode === null && !child.killed) child.kill(signal);
		});
	}
	child.on("error", (error) => {
		console.error(`pi-wechat-gateway: 无法启动 wechat-gateway-cli：${error.message}`);
		process.exit(1);
	});
	child.on("exit", (code, signal) => {
		if (signal) {
			process.kill(process.pid, signal);
			return;
		}
		process.exit(code ?? 1);
	});
}
