// 配置门禁：`Number("") === 0` 曾把「没设变量」当成 0，throttle / pollTimeout / requireReplyTtl 全部静默失效。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfig, parseClock } from "../src/config.ts";

const ENV_KEYS = [
	"PI_WECHAT_STATE",
	"PI_WECHAT_CREDENTIALS",
	"PI_WECHAT_BASE_URL",
	"PI_WECHAT_MAILBOX",
	"PI_WECHAT_THROTTLE_MS",
	"PI_WECHAT_POLL_TIMEOUT_MS",
	"PI_WECHAT_REPLY_TTL_MS",
	"PI_WECHAT_STALE_AFTER_MS",
	"PI_WECHAT_INBOX_TTL_MS",
	"PI_WECHAT_QUIET_FROM",
	"PI_WECHAT_QUIET_TO",
	"PI_WECHAT_HUB_SLUG",
];

function withEnv(values, fn) {
	const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	Object.assign(process.env, values);
	try {
		return fn();
	} finally {
		for (const k of ENV_KEYS) {
			const v = saved.get(k);
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("没设环境变量时用文档里的默认值（不能因为 Number(\"\")===0 而变 0）", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root }, () => loadConfig());
		assert.equal(cfg.throttleMs, 1500);
		assert.equal(cfg.pollTimeoutMs, 35_000);
		assert.equal(cfg.requireReplyTtlMs, 30 * 60_000, "0 会让「最近提问」路由完全失效");
		assert.equal(cfg.staleAfterMs, 10 * 60_000);
		assert.equal(cfg.inboxTtlMs, 12 * 60 * 60_000);
		assert.equal(cfg.hubSlug, "hub");
		assert.deepEqual([cfg.quietFrom, cfg.quietTo], [23 * 60 + 40, 7 * 60 + 30]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("环境变量能覆盖默认值；显式 0 仍然有效（inbox TTL 0 = 不过期）", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv(
			{ PI_WECHAT_STATE: root, PI_WECHAT_THROTTLE_MS: "250", PI_WECHAT_INBOX_TTL_MS: "0", PI_WECHAT_STALE_AFTER_MS: "120000" },
			() => loadConfig(),
		);
		assert.equal(cfg.throttleMs, 250);
		assert.equal(cfg.inboxTtlMs, 0);
		assert.equal(cfg.staleAfterMs, 120_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("空字符串按「没设」处理；非法值回退默认", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root, PI_WECHAT_THROTTLE_MS: "  ", PI_WECHAT_POLL_TIMEOUT_MS: "abc", PI_WECHAT_REPLY_TTL_MS: "-5" }, () => loadConfig());
		assert.equal(cfg.throttleMs, 1500);
		assert.equal(cfg.pollTimeoutMs, 35_000);
		assert.equal(cfg.requireReplyTtlMs, 30 * 60_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("凭据：自己那份优先；有墓碑则不退回旧插件那份", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const state = join(root, "state");
		const self = join(state, "credentials.json");
		mkdirSync(state, { recursive: true });
		writeFileSync(self, JSON.stringify({ token: "own-token", userId: "own-user", accountId: "bot-1" }));
		const cfg = withEnv({ PI_WECHAT_STATE: state }, () => loadConfig());
		assert.equal(cfg.token, "own-token");
		assert.equal(cfg.accountId, "bot-1");
		assert.equal(cfg.credentialsFile, self);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseClock：合法 HH:MM → 分钟，非法回退", () => {
	assert.equal(parseClock("07:30", 0), 450);
	assert.equal(parseClock("23:40", 0), 1420);
	assert.equal(parseClock("24:00", 99), 99);
	assert.equal(parseClock("7:5", 99), 99);
	assert.equal(parseClock("", 99), 99);
});
