// 第三方 SDK 深引的启动探针：4 个符号缺一个就必须响亮失败，而不是「日志里 poll-failed」。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
	PINNED_VENDOR_VERSION,
	VENDOR_SURFACE,
	probeVendor,
	reportVendorProbe,
	vendorHint,
	versionWarning,
} from "../src/vendor-probe.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const hook = join(here, "fixtures", "vendor-stub-hook.mjs");

const FULL = {
	getUpdates: async () => ({}),
	notifyStart: async () => ({}),
	notifyStop: async () => ({}),
	sendMessageWeixin: async () => ({}),
};

const importerOf = (surface) => async (specifier) => surface[specifier] ?? {};

test("4 个符号都在时探针通过", async () => {
	const result = await probeVendor(
		importerOf({
			"@tencent-weixin/openclaw-weixin/dist/src/api/api.js": {
				getUpdates: FULL.getUpdates,
				notifyStart: FULL.notifyStart,
				notifyStop: FULL.notifyStop,
			},
			"@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js": { sendMessageWeixin: FULL.sendMessageWeixin },
		}),
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.warnings, [], "版本与锁定值相同时不提示");
});

test("版本号与锁定值不同但符号齐全：只 warning，不阻断启动", async () => {
	const all = importerOf({
		"@tencent-weixin/openclaw-weixin/dist/src/api/api.js": {
			getUpdates: FULL.getUpdates,
			notifyStart: FULL.notifyStart,
			notifyStop: FULL.notifyStop,
		},
		"@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js": { sendMessageWeixin: FULL.sendMessageWeixin },
	});
	const result = await probeVendor(all, () => "9.9.9");
	assert.equal(result.ok, true, "接口在就照常启动");
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0], /9\.9\.9/);
	assert.match(result.warnings[0], new RegExp(PINNED_VENDOR_VERSION.replace(/\./g, "\\.")));

	const lines = [];
	assert.equal(await reportVendorProbe((line) => lines.push(line), all, () => "9.9.9"), true, "不阻断启动");
	assert.equal(lines.length, 1, "只一条 warning");
	assert.match(lines[0], /照常启动/);
	assert.equal(versionWarning(PINNED_VENDOR_VERSION), undefined, "版本相同 ⇒ 无 warning");
	assert.equal(versionWarning("unknown"), undefined, "读不到版本 ⇒ 无 warning");
});

test("缺符号时探针点名缺的那几个，并给出可操作建议", async () => {
	const result = await probeVendor(
		importerOf({
			"@tencent-weixin/openclaw-weixin/dist/src/api/api.js": { getUpdates: FULL.getUpdates },
			"@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js": {},
		}),
		() => PINNED_VENDOR_VERSION,
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /notifyStart, notifyStop/);
	assert.match(result.problems.join("\n"), /sendMessageWeixin/);
	assert.match(result.hint, new RegExp(PINNED_VENDOR_VERSION.replace(/\./g, "\\.")), "指回锁定版本");
	assert.doesNotMatch(result.hint, /当前安装/, "版本号等于锁定值时不得出现「当前安装 X，锁的是 X」这种自相矛盾句");
});

test("模块解析失败（上游加了 exports / 换了目录）也算缺符号", async () => {
	const result = await probeVendor(async (specifier) => {
		throw new Error(`Cannot find module '${specifier}'`);
	});
	assert.equal(result.ok, false);
	assert.equal(result.problems.length, VENDOR_SURFACE.length);
	assert.match(result.problems[0], /无法 import/);
	assert.match(vendorHint("9.9.9"), /当前安装 9\.9\.9/);
});

test("reportVendorProbe 把清单与建议逐行打到日志里（非 0 退出的前一步）", async () => {
	const lines = [];
	const ok = await reportVendorProbe(
		(line) => lines.push(line),
		importerOf({
			"@tencent-weixin/openclaw-weixin/dist/src/api/api.js": { getUpdates: FULL.getUpdates },
			"@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js": {},
		}),
	);
	assert.equal(ok, false);
	assert.match(lines[0], /启动失败/);
	assert.ok(lines.some((line) => /缺符号：notifyStart, notifyStop/.test(line)), lines.join(" | "));
	assert.ok(lines.some((line) => /sendMessageWeixin/.test(line)));
	assert.ok(lines.some((line) => /npm install/.test(line)), "给出修复命令");
});

test("run 子命令：第三方接口不匹配 ⇒ 退出码 4，且不起轮询/不写心跳", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-probe-"));
	const creds = join(root, "creds.json");
	writeFileSync(creds, JSON.stringify({ token: "t", userId: "me" }));
	const stateDir = join(root, "state");
	try {
		const result = await new Promise((resolve) => {
			const child = spawn(process.execPath, ["--import", hook, main, "run"], {
				env: { ...process.env, PI_WECHAT_STATE: stateDir, PI_WECHAT_CREDENTIALS: creds },
				timeout: 20_000,
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => (stderr += String(chunk)));
			child.stdout.resume();
			child.on("close", (status) => resolve({ status, stderr }));
		});
		assert.equal(result.status, 4, result.stderr);
		assert.match(result.stderr, /不匹配/);
		assert.match(result.stderr, /缺符号：notifyStart, notifyStop/);
		assert.match(result.stderr, /sendMessageWeixin/);
		assert.equal(existsSync(join(stateDir, "heartbeat.json")), false, "没进主循环");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
