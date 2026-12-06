// 运维 CLI 的行为门禁：清凭据必须挡住旧插件凭据、生命周期必须给可执行提示、--wait 必须真的等到结果。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { clearCredentials, heartbeatFresh, readClearedMarker, systemctl, waitForLogin, waitHealthy } from "../src/ops.ts";
import { renderQr } from "../src/qr.ts";
import { loadConfig } from "../src/config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");

const tmp = (tag) => mkdtempSync(join(tmpdir(), `pi-wx-${tag}-`));

test("credentials clear：删掉凭据与游标，保留 outbox，并写墓碑", () => {
	const state = tmp("clear");
	mkdirSync(join(state, "outbox"), { recursive: true });
	writeFileSync(join(state, "outbox", "a.json"), "{}");
	writeFileSync(join(state, "credentials.json"), JSON.stringify({ token: "t", userId: "u" }));
	writeFileSync(join(state, "sync.json"), "{}");
	writeFileSync(join(state, "context-tokens.json"), "{}");
	const res = clearCredentials(state, () => new Date("2026-12-04T12:00:00Z"));
	assert.deepEqual(res.removed.sort(), ["context-tokens.json", "credentials.json", "sync.json"]);
	assert.equal(existsSync(join(state, "credentials.json")), false);
	assert.equal(existsSync(join(state, "outbox", "a.json")), true, "队列不能被凭据清理波及");
	assert.equal(readClearedMarker(state)?.at, "2026-12-04T12:00:00.000Z");
	rmSync(state, { recursive: true, force: true });
});

test("墓碑挡住旧插件凭据：清掉后 loadConfig 不退回 legacy 文件", () => {
	const root = tmp("fallback");
	const home = join(root, "home");
	const legacyDir = join(home, ".pi", "agent", "wechat-assistant");
	mkdirSync(legacyDir, { recursive: true });
	writeFileSync(join(legacyDir, "credentials.json"), JSON.stringify({ token: "dead", userId: "old" }));
	const state = join(root, "state");
	const saved = { HOME: process.env.HOME, PI_WECHAT_STATE: process.env.PI_WECHAT_STATE, PI_WECHAT_CREDENTIALS: process.env.PI_WECHAT_CREDENTIALS };
	process.env.HOME = home;
	process.env.PI_WECHAT_STATE = state;
	delete process.env.PI_WECHAT_CREDENTIALS;

	// 没有墓碑时：退回 legacy（过渡行为，明确验证，不然墓碑测试可能是假绿）
	const before = loadConfig();
	assert.equal(before.token, "dead", "无墓碑时应仍能读到 legacy 凭据");

	clearCredentials(state);
	const after = loadConfig();
	assert.equal(after.token, "", "有墓碑时不得读回 legacy 凭据");
	assert.equal(after.credentialsFile, join(state, "credentials.json"), "凭据路径应指向状态目录（不存在即无凭据）");
	assert.equal(after.credentialCleared, true);

	// 重配（删除墓碑）后恢复自身凭据
	writeFileSync(join(state, "credentials.json"), JSON.stringify({ token: "fresh", userId: "new" }));
	rmSync(join(state, "credentials.cleared"));
	const relogin = loadConfig();
	assert.equal(relogin.token, "fresh");
	assert.equal(relogin.credentialCleared, false);

	for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	rmSync(root, { recursive: true, force: true });
});

test("systemctl：启动限流（start-limit-hit）要翻成 reset-failed 提示", () => {
	const r = systemctl("start", () => ({ code: 1, out: "", err: "Job for pi-wechat-gateway.service failed. See \"systemctl --user status\".\nStart request repeated too quickly." }));
	assert.equal(r.ok, false);
	assert.match(r.hint ?? "", /reset-failed/);
});

test("systemctl：单元没装 → 翻译成 install 提示（不泄漏原始依赖）", () => {
	const notLoaded = systemctl("start", () => ({ code: 5, out: "", err: "Failed to start pi-wechat-gateway.service: Unit pi-wechat-gateway.service not found." }));
	assert.equal(notLoaded.ok, false);
	assert.match(String(notLoaded.hint), /install/);
	const ok = systemctl("start", () => ({ code: 0, out: "", err: "" }));
	assert.equal(ok.ok, true);
	assert.equal(ok.hint, undefined);
});

test("waitForLogin：等到 connected / failed / 超时三种终态", async () => {
	const noSleep = async () => {};
	const connected = await waitForLogin(() => ({ stage: "connected", accountId: "x" }), { timeoutMs: 1000, sleep: noSleep });
	assert.equal(connected.state, "connected");
	const failed = await waitForLogin(() => ({ stage: "start-failed", message: "boom" }), { timeoutMs: 1000, sleep: noSleep });
	assert.equal(failed.state, "failed");
	let t = 0;
	const timeout = await waitForLogin(
		() => ({ stage: "qr", url: "u" }),
		{ timeoutMs: 3000, intervalMs: 1000, sleep: async (ms) => void (t += ms), now: () => t },
	);
	assert.equal(timeout.state, "timeout");
	assert.ok(t >= 3000, "必须真的等满超时");
	// 阴性控制：中间态不能被当成功
	const stillQr = await waitForLogin(() => ({ stage: "qr" }), { timeoutMs: 0, sleep: noSleep });
	assert.notEqual(stillQr.state, "connected");
});

test("waitHealthy：心跳超过 90 秒即判不新鲜，不拿旧心跳当活", async () => {
	const dir = tmp("hb");
	const file = join(dir, "heartbeat.json");
	const now = Date.parse("2026-12-04T12:00:00Z");
	writeFileSync(file, JSON.stringify({ at: "2026-12-04T11:58:00Z", pollOkAt: "2026-12-04T11:58:00Z" }));
	assert.equal(heartbeatFresh(file, () => now).fresh, false);
	let t = now;
	const r = await waitHealthy(file, { timeoutMs: 500, intervalMs: 250, now: () => t, sleep: async (ms) => void (t += ms) });
	assert.equal(r.fresh, false);
	writeFileSync(file, JSON.stringify({ at: "2026-12-04T11:59:40Z", pollOkAt: "2026-12-04T11:59:40Z" }));
	assert.equal(heartbeatFresh(file, () => now).fresh, true);

	// 刚重启时磁盘上还躺着上一个进程的心跳：fresh 但早于启动时刻，不能算就绪
	let t2 = now;
	const stale = await waitHealthy(file, { timeoutMs: 500, intervalMs: 250, now: () => t2, sleep: async (ms) => void (t2 += ms), sinceMs: now + 5000 });
	assert.equal(stale.fresh, false, "旧心跳不得让 start 判定成功");
	rmSync(dir, { recursive: true, force: true });
});

test("login 的二维码：能把配对链接画成可直接扫的终端块字符", async () => {
	const qr = await renderQr("https://liteapp.weixin.qq.com/q/abc?qrcode=deadbeef");
	assert.ok(qr && qr.length > 50, "二维码应为非空块字符画");
	assert.match(qr, /[▀▄█]/, "必须是终端可扫的块字符（否则只是文本）");
});

test("CLI status：干净状态要报「无凭据」并给 login 指引（不崩）", async () => {
	const root = tmp("cli");
	const state = join(root, "state");
	const env = { ...process.env, PI_WECHAT_STATE: state, HOME: root, PI_WECHAT_SYSTEMD: "off" };
	const run = (args) =>
		new Promise((resolve) => {
			execFile(process.execPath, [main, ...args], { env, timeout: 20_000 }, (error, stdout, stderr) =>
				resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
		});

	const status = await run(["status"]);
	assert.equal(status.code, 0);
	const parsed = JSON.parse(status.stdout);
	assert.equal(parsed.credentials.ok, false);
	assert.equal(parsed.service.unit, "pi-wechat-gateway.service");
	assert.equal(typeof parsed.heartbeatFresh, "boolean");
	assert.equal(parsed.delivery.mode, "mailbox", "status 必须自报入站投递模式");
	assert.equal(parsed.delivery.queue.depth, 0);

	const creds = await run(["check-credentials"]);
	assert.equal(creds.code, 3, "无凭据退出码 3，便于脚本判断");
	assert.match(creds.stdout, /pi-wechat-gateway login/);

	const unknown = await run(["nope"]);
	assert.equal(unknown.code, 2);
	assert.match(unknown.stderr, /未知子命令/);

	const clearNoYes = await run(["logout"]);
	assert.equal(clearNoYes.code, 2, "非交互终端必须拒绝删除");
	assert.match(clearNoYes.stderr, /--yes/);

	const cleared = await run(["logout", "--yes"]);
	assert.equal(cleared.code, 0, cleared.stderr);
	assert.equal(existsSync(join(state, "credentials.cleared")), true);
	const after = JSON.parse((await run(["status"])).stdout);
	assert.ok(after.credentials.cleared?.at, "status 必须显示墓碑时间");
	rmSync(root, { recursive: true, force: true });
});
