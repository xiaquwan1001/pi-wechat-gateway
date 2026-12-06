// 打包可安装性门禁：`npm i -g` 后的 .bin 必须真能跑（2026-12-06 实测：bin 指向 src/main.ts 时
// Node 拒绝剥离 node_modules 下的 .ts —— ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING，CLI 直接崩）。
// 这条用例走真实的 npm pack → npm install → .bin/pi-wechat-gateway status，改回 .ts bin 会立刻红。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const main = join(repo, "src", "main.ts");

const run = (cmd, args, opts = {}) =>
	new Promise((resolve) => {
		try {
			execFile(cmd, args, { cwd: repo, timeout: 120_000, ...opts }, (error, stdout, stderr) =>
				resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
		} catch (error) {
			resolve({ code: -1, stdout: "", stderr: String(error) });
		}
	});

test("打包门禁：npm pack → npm install → .bin/pi-wechat-gateway status 退出码 0，且 stderr 无类型剥离警告", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-pack-"));
	const prefix = join(root, "p");
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	try {
		// 不解析 npm 的 stdout（在 `npm test` 里 loglevel 会被外层改掉，`--json --silent` 可能什么都不打）：
		// 直接看 --pack-destination 里落下的 tarball。
		const packed = await run("npm", ["pack", "--pack-destination", root, "--silent"]);
		const tarballs = readdirSync(root).filter((f) => f.endsWith(".tgz"));
		assert.equal(packed.code === 0 && tarballs.length === 1, true, `npm pack 失败（${packed.code}）：${packed.stderr}`);
		const tgz = join(root, tarballs[0]);

		// 真实安装；离线缓存不可用时退回「解包 + 建 .bin 符号链接」（npm 装 bin 就是这么做的），
		// 断言的核心不变：入口必须能在 node_modules 里跑起来。
		const installed = await run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline", tgz]);
		let how = "npm install --offline";
		if (installed.code !== 0) {
			how = "tarball 解包 + .bin 符号链接（离线缓存不可用）";
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			const unpack = await run("tar", ["-xzf", tgz, "-C", join(prefix, "node_modules"), "--strip-components", "1", "--one-top-level=pi-wechat-gateway"]);
			assert.equal(unpack.code, 0, `解包失败：${unpack.stderr}`);
			mkdirSync(join(prefix, "node_modules", ".bin"), { recursive: true });
			symlinkSync(join(prefix, "node_modules", "pi-wechat-gateway", "bin", "pi-wechat-gateway.mjs"), join(prefix, "node_modules", ".bin", "pi-wechat-gateway"));
			process.stderr.write(`[npm-install.test] 用了降级路径：${how}\n`);
		}
		const bin = join(prefix, "node_modules", ".bin", "pi-wechat-gateway");
		assert.equal(existsSync(bin), true, `没有 bin 链接（${how}）`);
		const pkg = JSON.parse(readFileSync(join(prefix, "node_modules", "pi-wechat-gateway", "package.json"), "utf8"));
		assert.equal(pkg.bin["pi-wechat-gateway"], "bin/pi-wechat-gateway.mjs", "bin 必须指向包装器，不能是 .ts（Node 拒绝剥离 node_modules 下的 .ts）");
		assert.equal(existsSync(join(prefix, "node_modules", "pi-wechat-gateway", "src", "main.ts")), true, "files 必须带上 src");

		const env = { ...process.env, HOME: home, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_SYSTEMD: "off" };
		const status = await run(bin, ["status"], { env, cwd: home });
		assert.equal(status.code, 0, `装好的 CLI 跑不起来（${how}）：${status.stderr}`);
		const parsed = JSON.parse(status.stdout);
		assert.equal(parsed.delivery.mode, "mailbox", "默认模式必须是 mailbox（线上行为）");
		assert.equal(parsed.delivery.queue.depth, 0);
		assert.doesNotMatch(status.stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/, "类型剥离在 node_modules 下不可用 —— 说明 bin 又指回 .ts 了");
		assert.doesNotMatch(status.stderr, /ExperimentalWarning/, "包装器的 shebang 必须压掉这一条警告（用户不该每次跑 CLI 都看到）");

		// MCP 入口同样要能从安装位置起：握手 + 工具表各一条断言
		const mcp = await new Promise((resolve) => {
			const child = execFile(bin, ["mcp"], { env, cwd: home, timeout: 60_000 }, (error, stdout, stderr) =>
				resolve({ code: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
			child.stdin?.end(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
			);
		});
		assert.equal(mcp.code, 0, mcp.stderr);
		const replies = mcp.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
		assert.equal(replies[0].result.protocolVersion, "2025-11-25");
		assert.deepEqual(
			replies[1].result.tools.map((t) => t.name).sort(),
			["wechat_pull", "wechat_send", "wechat_status"],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("线上路径零变更：systemd 单元仍直接跑 `node src/main.ts run`，仓库内直跑 status 正常", async () => {
	const unit = readFileSync(join(repo, "systemd", "pi-wechat-gateway.service"), "utf8");
	assert.match(unit, /ExecStart=.*src\/main\.ts run/, "包装器只是 npm 包的 bin 入口，不能改 unit 的入口");
	assert.match(unit, /^Environment=PI_WECHAT_STATE=/m);
	// 默认（不设 PI_WECHAT_DELIVER）必须还是旧行为，否则 systemd 重启那一刻线上就换通道了
	const root = mkdtempSync(join(tmpdir(), "pi-wx-direct-"));
	try {
		const status = await run(process.execPath, [main, "status"], {
			env: { ...process.env, HOME: root, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_SYSTEMD: "off" },
		});
		assert.equal(status.code, 0, status.stderr);
		assert.equal(JSON.parse(status.stdout).delivery.mode, "mailbox");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
