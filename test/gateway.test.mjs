import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { handleInbound, drainOutbox, runGateway, bodyOf, quoteOf } from "../src/gateway.ts";
import { drainPending, listPresence } from "../src/mailbox.ts";
import { listOutbox, writeOutbox } from "../src/queue.ts";

const fixedNow = (iso) => () => new Date(iso);

function makeEnv({ now = "2026-12-04T12:00:00+08:00", quietFrom = 23 * 60 + 40, quietTo = 7 * 60 + 30 } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-gw-"));
	const stateDir = join(root, "state");
	const mailboxDir = join(root, "mailbox");
	const presenceDir = join(mailboxDir, "presence");
	mkdirSync(presenceDir, { recursive: true });
	const cfg = {
		baseUrl: "https://example.invalid",
		token: "t",
		userId: "me",
		stateDir,
		credentialsFile: join(root, "creds.json"),
		mailboxDir,
		presenceDir,
		quietFrom,
		quietTo,
		throttleMs: 0,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		hubSlug: "hub",
	};
	const logs = [];
	const sent = [];
	const deps = {
		getUpdates: async () => ({ msgs: [] }),
		sendText: async (p) => {
			sent.push(p);
			return {};
		},
		sleep: async () => {},
		now: fixedNow(now),
		log: (kind, fields) => logs.push({ kind, ...(fields ?? {}) }),
	};
	const presence = (pid, cwd) => writeFileSync(join(presenceDir, `${pid}.json`), JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString() }));
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	return { root, stateDir, mailboxDir, presenceDir, cfg, deps, logs, sent, presence, cleanup };
}

const state = () => ({ syncBuf: "", contextTokens: {} });

test("入站：带前缀 + 在线 → 直接进信箱，并记录 context_token", () => {
	const env = makeEnv();
	try {
		env.presence(4242, "/tmp/proj-a");
		const st = state();
		const out = handleInbound(env.cfg, { from_user_id: "me", context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "@proj-a 跑一下测试" } }] }, st, env.deps);
		assert.equal(out.slug, "proj-a");
		assert.equal(st.contextTokens.me, "ctx-1");
		const files = readdirSync(join(env.mailboxDir, "inbox", "4242"));
		assert.equal(files.length, 1);
		const msg = JSON.parse(readFileSync(join(env.mailboxDir, "inbox", "4242", files[0]), "utf8"));
		assert.equal(msg.text, "【微信·proj-a】跑一下测试");
		assert.equal(msg.from, "wechat:proj-a");
	} finally {
		env.cleanup();
	}
});

test("入站：引用回复按被引用消息里的 [slug] 路由；离线则落 pending", () => {
	const env = makeEnv();
	try {
		env.presence(7, "/tmp/other");
		const out = handleInbound(
			env.cfg,
			{ from_user_id: "me", item_list: [{ type: 1, text_item: { text: "确认" }, ref_msg: { title: "[lobcorp] 需要你确认" } }] },
			state(),
			env.deps,
		);
		assert.equal(out.slug, "lobcorp");
		const pending = JSON.parse(readFileSync(join(env.stateDir, "pending", "lobcorp.json"), "utf8"));
		assert.match(pending.text, /【微信·lobcorp】确认/);
	} finally {
		env.cleanup();
	}
});

test("入站：非本人账号的消息忽略；空文本忽略", () => {
	const env = makeEnv();
	try {
		assert.equal(handleInbound(env.cfg, { from_user_id: "stranger", item_list: [{ type: 1, text_item: { text: "hi" } }] }, state(), env.deps), null);
		assert.equal(env.logs.some((l) => l.kind === "inbound-dropped" && l.reason === "from-mismatch"), true, "丢弃必须留痕");
		assert.equal(handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: "   " } }] }, state(), env.deps), null);
	} finally {
		env.cleanup();
	}
});

test("离线 pending：会话上线后由 drainPending 投递并清掉", () => {
	const env = makeEnv();
	try {
		handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: "@late 你好" } }] }, state(), env.deps);
		assert.equal(drainPending(join(env.stateDir, "pending"), env.presenceDir, env.mailboxDir).length, 0, "不在线时不投");
		env.presence(99, "/tmp/late");
		assert.deepEqual(drainPending(join(env.stateDir, "pending"), env.presenceDir, env.mailboxDir), ["late"]);
		assert.equal(existsSync(join(env.stateDir, "pending", "late.json")), false);
		assert.equal(readdirSync(join(env.mailboxDir, "inbox", "99")).length, 1);
	} finally {
		env.cleanup();
	}
});

test("出站：urgent 免打扰也发；digest 在免打扰里留在 outbox", async () => {
	const env = makeEnv({ now: "2026-12-04T23:50:00+08:00" });
	try {
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "紧急", priority: "urgent", createdAt: "2026-12-04T15:50:00.000Z" });
		writeOutbox(join(env.stateDir, "outbox"), { id: "2", slug: "b", text: "日报", priority: "digest", createdAt: "2026-12-04T15:50:01.000Z" });
		const st = state();
		const sentCount = await drainOutbox(env.cfg, st, env.deps);
		assert.equal(sentCount, 1);
		assert.equal(env.sent.length, 1);
		assert.match(env.sent[0].text, /^\[a\] 紧急/);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 1, "digest 必须留着等免打扰结束");
	} finally {
		env.cleanup();
	}
});

test("出站：多条 digest 合并成一条；requiresReply 记成 pendingReply", async () => {
	const env = makeEnv();
	try {
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "第一件", priority: "digest", requiresReply: true, createdAt: "2026-12-04T04:00:00.000Z" });
		writeOutbox(join(env.stateDir, "outbox"), { id: "2", slug: "b", text: "第二件", priority: "digest", createdAt: "2026-12-04T04:00:01.000Z" });
		const st = state();
		await drainOutbox(env.cfg, st, env.deps);
		assert.equal(env.sent.length, 1, "合并后只发一条");
		assert.match(env.sent[0].text, /\[a\] 第一件/);
		assert.match(env.sent[0].text, /\[b\] 第二件/);
		assert.equal(st.pending.slug, "a");
	} finally {
		env.cleanup();
	}
});

test("出站：发送失败重试 3 次后落 failed", async () => {
	const env = makeEnv();
	try {
		env.deps.sendText = async () => {
			throw new Error("boom");
		};
		writeOutbox(join(env.stateDir, "outbox"), { id: "1", slug: "a", text: "x", priority: "now", createdAt: "2026-12-04T04:00:00.000Z" });
		const st = state();
		for (let i = 0; i < 3; i += 1) await drainOutbox(env.cfg, st, env.deps);
		assert.equal(listOutbox(join(env.stateDir, "outbox")).length, 0);
		assert.equal(readdirSync(join(env.stateDir, "failed")).length, 1);
	} finally {
		env.cleanup();
	}
});

test("解析：bodyOf 支持文本/语音转写/媒体占位；quoteOf 取 ref_msg", () => {
	assert.equal(bodyOf({ item_list: [{ type: 1, text_item: { text: "hi" } }] }), "hi");
	assert.equal(bodyOf({ item_list: [{ type: 3, voice_item: { text: "语音转写" } }] }), "语音转写");
	assert.equal(bodyOf({ item_list: [{ type: 2 }] }), "[图片]");
	assert.equal(bodyOf({}), "");
	assert.equal(quoteOf({ item_list: [{ type: 1, text_item: { text: "x" }, ref_msg: { title: "[a] 原消息" } }] }), "[a] 原消息");
	assert.equal(quoteOf({ item_list: [{ type: 1, text_item: { text: "x" } }] }), null);
});

test("presence：陈旧心跳不算在线", () => {
	const env = makeEnv();
	try {
		writeFileSync(join(env.presenceDir, "1.json"), JSON.stringify({ pid: 1, cwd: "/tmp/a", heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
		assert.deepEqual(listPresence(env.presenceDir), []);
	} finally {
		env.cleanup();
	}
});

test("启动握手：notifyStart → 轮询 → 退出 notifyStop（顺序固定）", async () => {
	const env = makeEnv();
	try {
		const calls = [];
		const ac = new AbortController();
		const deps = {
			...env.deps,
			notifyStart: async () => calls.push("start"),
			notifyStop: async () => calls.push("stop"),
			getUpdates: async () => {
				calls.push("poll");
				ac.abort();
				return { msgs: [] };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		assert.deepEqual(calls, ["start", "poll", "stop"]);
		assert.equal(env.logs.some((l) => l.kind === "notify-start"), true);
	} finally {
		env.cleanup();
	}
});

test("轮询被服务端拒绝（ret!=0）不得当作成功", async () => {
	const env = makeEnv();
	try {
		const ac = new AbortController();
		let polls = 0;
		const deps = {
			...env.deps,
			getUpdates: async () => {
				polls += 1;
				if (polls >= 2) ac.abort();
				return { msgs: [], ret: -14, errmsg: "session expired" };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		assert.equal(env.logs.filter((l) => l.kind === "poll-rejected").length >= 1, true, "ret!=0 必须记 poll-rejected");
		assert.equal(env.logs.filter((l) => l.kind === "poll-failed").length, 0);
	} finally {
		env.cleanup();
	}
});
