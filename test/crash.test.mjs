// 崩溃兜底门禁（审计 §2.8）：没有 handler 时进程会「响一声就没了」，而 unit 之前是
// Restart=on-failure + 3 次/300s ⇒ 忙时崩 4 次就进 failed，单通道网关停 = 全仓收不到微信。
// 判据：两个 handler 都必须「记一行 + exit(1)」，且 unit 必须 always/10 次。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { installCrashHandlers } from "../src/main.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const unitFile = join(here, "..", "systemd", "pi-wechat-gateway.service");

/** 跑一段触发崩溃的脚本，返回退出码与 stderr 里带 `"kind"` 的那几行（journal 行）。 */
async function crashSmoke(trigger, { install }) {
	const script = `
${install ? `const { installCrashHandlers } = await import(${JSON.stringify(main)});\ninstallCrashHandlers();` : `await import(${JSON.stringify(main)});`}
${trigger}
`;
	return new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			["--input-type=module", "-e", script],
			{ env: { ...process.env, PI_WECHAT_STATE: join(here, "..", ".tmp-never-used") }, timeout: 20_000 },
			(error, stdout, stderr) => {
				const lines = String(stderr)
					.split("\n")
					.filter((l) => l.includes('"kind"'));
				resolve({ code: error ? (error.code ?? 1) : 0, lines, stderr: String(stderr) });
			},
		);
		child.stdin?.end();
	});
}

const REJECT = 'Promise.reject(new Error("smoke-rejection"));';
const THROW_ASYNC = 'setTimeout(() => {\n\tthrow new Error("smoke-exception");\n}, 0);';

test("installCrashHandlers：两个事件各注册一个 handler，收到即记一行 + exit(1)（不吞、不静默）", () => {
	const before = {
		uncaughtException: process.listeners("uncaughtException"),
		unhandledRejection: process.listeners("unhandledRejection"),
	};
	const lines = [];
	const exits = [];
	installCrashHandlers({ log: (line) => lines.push(line), exit: (code) => exits.push(code) });
	let addedUE = [];
	let addedUR = [];
	try {
		addedUE = process.listeners("uncaughtException").filter((f) => !before.uncaughtException.includes(f));
		addedUR = process.listeners("unhandledRejection").filter((f) => !before.unhandledRejection.includes(f));
		assert.equal(addedUE.length, 1, "uncaughtException 必须挂上（多挂/没挂都说明注册逻辑变了）");
		assert.equal(addedUR.length, 1, "unhandledRejection 必须挂上");
		assert.deepEqual(lines, [], "注册本身不该记日志");

		addedUE[0](new Error("boom-ue"));
		assert.deepEqual(exits, [1], "未捕获异常必须 exit(1)，否则主循环带着坏状态继续跑");
		assert.equal(lines.length, 1, "一次崩溃只记一行");
		const ue = JSON.parse(lines[0]);
		assert.equal(ue.kind, "uncaught-exception");
		assert.match(ue.error, /boom-ue/);
		assert.match(ue.ts, /^\d{4}-\d\d-\d\dT/);

		addedUR[0]("plain-reason", {});
		assert.deepEqual(exits, [1, 1], "未处理的 rejection 同样 exit(1)");
		assert.equal(lines.length, 2);
		const ur = JSON.parse(lines[1]);
		assert.equal(ur.kind, "unhandled-rejection");
		assert.match(ur.error, /plain-reason/);
	} finally {
		for (const fn of addedUE) process.removeListener("uncaughtException", fn);
		for (const fn of addedUR) process.removeListener("unhandledRejection", fn);
	}
});

test("真实进程冒烟：unhandled rejection 与异步 throw 都是「exit 1 + stderr 恰一行 journal」", async () => {
	for (const [trigger, kind] of [
		[REJECT, "unhandled-rejection"],
		[THROW_ASYNC, "uncaught-exception"],
	]) {
		const r = await crashSmoke(trigger, { install: true });
		assert.equal(r.code, 1, `${kind}：必须以 1 退出，交给 systemd restart`);
		assert.equal(r.lines.length, 1, `${kind}：只记一行 journal，实际：${r.stderr}`);
		const line = JSON.parse(r.lines[0]);
		assert.equal(line.kind, kind);
		assert.ok(line.error.includes("smoke-"), `日志里要带原始错误：${line.error}`);
	}
});

test("阴性对照：不装 handler 时 stderr 里没有我们的 journal 行（说明冒烟测的是 handler，不是 node 默认行为）", async () => {
	const r = await crashSmoke(REJECT, { install: false });
	assert.equal(r.code, 1, "node 默认行为同样是 1 —— 所以退出码本身不足以证明兜底生效");
	assert.equal(r.lines.length, 0, `不该出现 journal 行：${r.lines.join("\n")}`);
	assert.match(r.stderr, /smoke-rejection/, "node 默认会把 rejection 打到 stderr（形状与我们的一行不同）");
});

/** unit 重启策略断言：正常异常崩溃要自愈（always），「重启也不会自愈」的配置类失败要不重启。 */
function assertRestartPolicy(unit) {
	assert.match(unit, /^Restart=always$/m, "on-failure 挡不住被人/系统 kill 掉，单通道网关必须 always");
	assert.doesNotMatch(unit, /^Restart=on-failure$/m);
	assert.match(unit, /^StartLimitBurst=10$/m, "3 次/300s 太紧：忙时崩 4 次就进 failed，要人工 reset-failed");
	assert.doesNotMatch(unit, /^StartLimitBurst=3$/m);
	assert.match(unit, /全仓收不到/, "注释要写清为什么放宽/为什么 always");
	// 无凭据（exit 3）/ vendor 探针缺符号（exit 4）重试 11 次也不会自愈：那 110s 里单通道网关收不到
	// 任何消息，只是把同一句原因刷进 journal。这类必须直接 failed 等人修。
	assert.match(unit, /^RestartPreventExitStatus=3 4$/m, "配置/探针类失败（exit 3/4）必须不重启，直接进 failed 等人");
	assert.match(unit, /exit 3[^\n]*凭据/, "注释要写清 3 = 没凭据/没配对（否则没人知道该跑 login）");
	assert.match(unit, /exit 4[^\n]*探针/, "注释要写清 4 = vendor 探针缺符号（否则没人知道该重装 SDK）");
}

test("systemd 单元：Restart=always + StartLimitBurst=10 + RestartPreventExitStatus=3 4，并写明「单通道：停 = 全仓收不到」", () => {
	assertRestartPolicy(readFileSync(unitFile, "utf8"));
});

test("阴性对照：fixture 去掉 `RestartPreventExitStatus=3 4`（或把 4 漏掉）⇒ 上面的断言必须红", () => {
	const real = readFileSync(unitFile, "utf8");
	const withoutPrevent = real.replace(/^RestartPreventExitStatus=.*\n/m, "");
	assert.notEqual(withoutPrevent, real, "fixture 构造失败：unit 里已经没有那行，阴性对照就失去意义");
	assert.throws(() => assertRestartPolicy(withoutPrevent), /必须不重启/, "整行被删时必须红");
	const missingProbe = real.replace(/^RestartPreventExitStatus=3 4$/m, "RestartPreventExitStatus=3");
	assert.notEqual(missingProbe, real, "fixture 构造失败：值没被改到");
	assert.throws(() => assertRestartPolicy(missingProbe), /必须不重启/, "只防 3、漏了 4 同样要红（探针失败仍会被拉起 11 次）");
	assertRestartPolicy(real);
});

test("退出码含义与 unit 一致：`run` 没凭据 ⇒ 3（vendor 探针缺符号 ⇒ 4，见 vendor-probe.test.mjs）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-exit3-"));
	try {
		const r = await new Promise((resolve) => {
			const child = execFile(
				process.execPath,
				[main, "run"],
				{
					env: { ...process.env, HOME: root, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_CREDENTIALS: join(root, "absent.json") },
					timeout: 20_000,
				},
				(error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stderr: String(stderr) }),
			);
			child.stdout?.resume();
		});
		assert.equal(r.code, 3, `没凭据必须 exit 3 —— unit 的 RestartPreventExitStatus 认的就是这个数：${r.stderr}`);
		assert.match(r.stderr, /pi-wechat-gateway login/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// 接线检查（文本形态，与 npm-install 里「unit 仍指 src/main.ts」同式）：handler 写得再对，
// 没人 install 也等于没写。CLI 一遇到崩溃就 exit，外部没法在存活窗口里数 listener，只能看接线。
test("接线：CLI 直接执行分支必须调 installCrashHandlers()", () => {
	const src = readFileSync(main, "utf8");
	assert.match(src, /if \(invokedDirectly\) \{\n\tinstallCrashHandlers\(\);/, "invokedDirectly 分支要先装兜底再跑 main()");
});
