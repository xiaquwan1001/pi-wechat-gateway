// 入站投递适配器门禁：mailbox（线上默认）必须保持旧行为，queue 必须完全不碰 pi-mailbox。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { claimQueuedInbound, deliverInbound, deliveryModeOf, drainDelivered, listQueuedInbound, queueDepth, writeQueuedInbound } from "../src/deliver.ts";
import { handleInbound, runGateway } from "../src/gateway.ts";
import { slugFor } from "../src/slug.ts";

const NOW = new Date("2026-12-06T12:00:00+08:00");

function makeEnv(mode = "queue") {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-deliver-"));
	const stateDir = join(root, "state");
	const mailboxDir = join(root, "mailbox");
	const presenceDir = join(mailboxDir, "presence");
	mkdirSync(presenceDir, { recursive: true });
	const cfg = {
		baseUrl: "https://example.invalid",
		token: "t",
		userId: "me",
		accountId: "",
		stateDir,
		credentialsFile: join(root, "creds.json"),
		credentialCleared: false,
		delivery: mode,
		mailboxDir,
		presenceDir,
		quietFrom: 0,
		quietTo: 0,
		throttleMs: 0,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		staleAfterMs: 10 * 60_000,
		inboxTtlMs: 12 * 60 * 60_000,
		hubSlug: "hub",
	};
	const logs = [];
	const deps = { getUpdates: async () => ({ msgs: [] }), sendText: async () => ({}), sleep: async () => {}, now: () => NOW, log: (kind, fields) => logs.push({ kind, ...fields }) };
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	return { root, stateDir, mailboxDir, presenceDir, cfg, deps, logs, cleanup };
}

test("deliveryModeOf：默认与无法识别的值一律 mailbox（线上行为不能因为拼错而改）", () => {
	assert.equal(deliveryModeOf(undefined), "mailbox");
	assert.equal(deliveryModeOf(""), "mailbox");
	assert.equal(deliveryModeOf("  MAILBOX "), "mailbox");
	assert.equal(deliveryModeOf("Queue"), "queue");
	assert.equal(deliveryModeOf("q"), "mailbox", "只认 queue，不做模糊匹配");
	assert.equal(deliveryModeOf("yes"), "mailbox");
});

test("queue 模式：没有 presence 也能收，落在 stateDir/inbox-queue/<slug>/ 且带 slug/正文/到达时间", () => {
	const env = makeEnv("queue");
	try {
		const out = handleInbound(env.cfg, { from_user_id: "me", item_list: [{ type: 1, text_item: { text: "@proj-a 跑一下测试" } }] }, { syncBuf: "", contextTokens: {} }, env.deps);
		assert.equal(out.slug, "proj-a");
		const files = readdirSync(join(env.stateDir, "inbox-queue", "proj-a"));
		assert.equal(files.length, 1);
		const item = JSON.parse(readFileSync(join(env.stateDir, "inbox-queue", "proj-a", files[0]), "utf8"));
		assert.equal(item.slug, "proj-a");
		assert.equal(item.text, "跑一下测试", "queue 存原始正文，前缀在拉取时算");
		assert.equal(item.arrivedAt, NOW.toISOString());
		assert.equal(typeof item.sentAt, "string");
		assert.equal(env.logs.find((l) => l.kind === "inbound").via, "queue");
		// 队列模式绝不能顺手写 pi-mailbox（否则「解耦」只是嘴上说说）
		assert.equal(existsSync(join(env.mailboxDir, "inbox")), false);
		assert.equal(existsSync(join(env.stateDir, "pending")), false, "queue 模式没有 pending 概念");
	} finally {
		env.cleanup();
	}
});

test("mailbox 模式：在线进 inbox、离线进 pending（旧行为逐字保持）", () => {
	const env = makeEnv("mailbox");
	try {
		// 在线：presence.cwd → slug 是「相对 $HOME」口径，这里直接用 slugFor 反推
		const cwd = join(process.env.HOME ?? "", "proj-a");
		writeFileSync(join(env.presenceDir, "4242.json"), JSON.stringify({ pid: 4242, cwd, heartbeatAt: new Date().toISOString() }));
		assert.equal(slugFor(cwd), "proj-a", "夹具目录必须映射成预期 slug");
		const online = deliverInbound(env.cfg, { slug: "proj-a", text: "在吗", now: NOW, sentAt: NOW });
		assert.equal(online.via, "inbox");
		assert.deepEqual(readdirSync(join(env.mailboxDir, "inbox", "4242")).length, 1);

		const offline = deliverInbound(env.cfg, { slug: "proj-b", text: "不在吗", now: NOW, sentAt: NOW });
		assert.equal(offline.via, "pending");
		const pending = JSON.parse(readFileSync(offline.file, "utf8"));
		assert.equal(pending.slug, "proj-b");
		assert.equal(pending.text, "不在吗");
		assert.equal(existsSync(join(env.stateDir, "inbox-queue")), false);
		assert.deepEqual(drainDelivered(env.cfg, NOW), []);
	} finally {
		env.cleanup();
	}
});

test("queueDepth：条数 + 每个 slug 最老一条等了多久（压着没人拉要看得出来）", () => {
	const env = makeEnv("queue");
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		writeQueuedInbound(queueDir, { slug: "a", text: "旧", sentAt: "2026-12-06T03:00:00.000Z", arrivedAt: "2026-12-06T03:00:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "a", text: "新", sentAt: "2026-12-06T03:50:00.000Z", arrivedAt: "2026-12-06T03:50:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "b", text: "别的", sentAt: "2026-12-06T03:30:00.000Z", arrivedAt: "2026-12-06T03:30:00.000Z" });
		const depth = queueDepth(queueDir, Date.parse("2026-12-06T04:00:00.000Z"));
		assert.equal(depth.depth, 3);
		assert.deepEqual(
			depth.slugs.map((s) => [s.slug, s.count, s.oldestAgeSec]),
			[
				["a", 2, 3600],
				["b", 1, 1800],
			],
		);
		assert.equal(queueDepth(join(env.stateDir, "nope")).depth, 0, "目录不存在算空队列，不抛");
	} finally {
		env.cleanup();
	}
});

test("listQueuedInbound：跨 slug 按到达时间升序，坏文件跳过", () => {
	const env = makeEnv("queue");
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		writeQueuedInbound(queueDir, { slug: "b", text: "第二", sentAt: NOW.toISOString(), arrivedAt: "2026-12-06T04:00:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "a", text: "第一", sentAt: NOW.toISOString(), arrivedAt: "2026-12-06T03:00:00.000Z" });
		writeFileSync(join(queueDir, "a", "broken.json"), "{not json");
		assert.deepEqual(
			listQueuedInbound(queueDir).map((e) => e.item.text),
			["第一", "第二"],
		);
	} finally {
		env.cleanup();
	}
});

test("claimQueuedInbound：rename 是原子的，同一条只能被拉走一次", () => {
	const env = makeEnv("queue");
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		const readDir = join(env.stateDir, "inbox-queue-read");
		writeQueuedInbound(queueDir, { slug: "a", text: "唯一一条", sentAt: NOW.toISOString(), arrivedAt: NOW.toISOString() });
		const [entry] = listQueuedInbound(queueDir);
		const first = claimQueuedInbound(entry, readDir);
		assert.ok(first, "第一个消费者拿到");
		assert.equal(claimQueuedInbound(entry, readDir), null, "第二个消费者不能重复拿到");
		assert.equal(listQueuedInbound(queueDir).length, 0);
		assert.equal(JSON.parse(readFileSync(first, "utf8")).text, "唯一一条");
		assert.equal(existsSync(join(readDir, "a")), true, "已读按 slug 归档，便于审计");
	} finally {
		env.cleanup();
	}
});

test("queue 模式：主循环收消息不需要 presence（跑一轮 runGateway 就落队列）", async () => {
	const env = makeEnv("queue");
	try {
		const ac = new AbortController();
		let polls = 0;
		const deps = {
			...env.deps,
			getUpdates: async () => {
				polls += 1;
				if (polls > 1) {
					ac.abort();
					return { msgs: [] };
				}
				return { msgs: [{ from_user_id: "me", item_list: [{ type: 1, text_item: { text: "@proj-x 队列里见" } }] }] };
			},
			sleep: async () => {},
		};
		await runGateway(env.cfg, deps, ac.signal);
		const queued = listQueuedInbound(join(env.stateDir, "inbox-queue"));
		assert.deepEqual(
			queued.map((e) => [e.slug, e.item.text]),
			[["proj-x", "队列里见"]],
			"没有 presence 也必须收下（这是 queue 模式存在的理由）",
		);
		assert.equal(existsSync(join(env.mailboxDir, "inbox")), false, "queue 模式不写 pi-mailbox 信箱");
		assert.equal(readdirSync(join(env.stateDir, "pending")).length, 0, "queue 模式也不落 pending（空目录是 runGateway 的 ensureDirs）");
	} finally {
		env.cleanup();
	}
});
