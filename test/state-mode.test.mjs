// 权限门禁（审计 §2.7）：状态/队列 JSON 里有完整聊天正文，默认 0644 = 同机其它用户能读。
// 判据只有一条：stat 出来的低 9 位必须恰好是 0600（文件）/ 0700（目录）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { gwPaths } from "../src/config.ts";
import { claimQueuedInbound, writeQueuedInbound } from "../src/deliver.ts";
import { saveState } from "../src/gateway.ts";
import { deliverInbox, writePending } from "../src/mailbox.ts";
import { clearCredentials } from "../src/ops.ts";
import { ensureDirs, finish, writeOutbox } from "../src/queue.ts";

// umask 必须钉死：CI/本地若是 0077，裸写也会得到 0600，这里的 0600 断言就退化成假绿。
const savedUmask = process.umask(0o022);
after(() => process.umask(savedUmask));

const mode = (file) => statSync(file).mode & 0o777;
const tmp = (tag) => mkdtempSync(join(tmpdir(), `pi-wx-mode-${tag}-`));
const withRoot = (tag, fn) => {
	const root = tmp(tag);
	try {
		return fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
};

test("阴性对照：同一 umask 下裸 writeFileSync 是 0644 —— 断言确实能分出「有没有走 helper」", () => {
	withRoot("bare", (root) => {
		const bare = join(root, "bare.json");
		writeFileSync(bare, "{}\n");
		assert.equal(mode(bare), 0o644, "umask 022 下裸写应为 0644");
		assert.notEqual(mode(bare), 0o600, "若这里是 0600，说明 umask 没钉住，后续断言会假绿");
	});
});

test("outbox：ensureDirs 建 0700 目录，writeOutbox 落 0600 文件（含正文）", () => {
	withRoot("outbox", (root) => {
		const outbox = join(root, "state", "outbox");
		ensureDirs({ outbox });
		assert.equal(mode(outbox), 0o700);
		assert.equal(mode(join(root, "state")), 0o700, "递归建出来的 stateDir 也不能是 0755");

		const file = writeOutbox(outbox, { id: "1", slug: "a", text: "机密正文", createdAt: "2026-12-06T12:00:00.000Z" });
		assert.equal(mode(file), 0o600);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).text, "机密正文", "内容不变，只改权限");
	});
});

test("finish：sent/failed 里合并 extra 后仍是 0600", () => {
	withRoot("finish", (root) => {
		const stateDir = join(root, "state");
		const p = gwPaths(stateDir);
		ensureDirs({ working: p.working, sent: p.sent });
		const working = join(p.working, "x.json");
		writeFileSync(working, `${JSON.stringify({ slug: "a", text: "hi" })}\n`);
		finish(working, p.sent, { sentAt: "2026-12-06T12:00:00.000Z" });
		const file = join(p.sent, "x.json");
		assert.equal(mode(file), 0o600);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).sentAt, "2026-12-06T12:00:00.000Z");
	});
});

test("queue 投递：inbox-queue/<slug> 目录 0700、消息文件 0600；拉走后 read 目录同样 0700", () => {
	withRoot("queue", (root) => {
		const stateDir = join(root, "state");
		const queueDir = join(stateDir, "inbox-queue");
		const file = writeQueuedInbound(queueDir, { slug: "proj-a", text: "线上报错", sentAt: "2026-12-06T12:00:00.000Z", arrivedAt: "2026-12-06T12:00:00.000Z" });
		assert.equal(mode(join(queueDir, "proj-a")), 0o700);
		assert.equal(mode(file), 0o600);

		const readDir = join(stateDir, "inbox-queue-read");
		const claimed = claimQueuedInbound({ file, slug: "proj-a", item: JSON.parse(readFileSync(file, "utf8")) }, readDir);
		assert.equal(mode(join(readDir, "proj-a")), 0o700);
		assert.equal(mode(claimed), 0o600, "rename 不改 mode，但也不能因为落盘路径变化变成 0644");
	});
});

test("mailbox 投递：pending 与 inbox/<pid> 都是 0700，条目 0600，且 pi-mailbox 契约字段不变", () => {
	withRoot("mailbox", (root) => {
		const pendingDir = join(root, "state", "pending");
		const pending = writePending(pendingDir, { slug: "a", text: "离线消息", at: "2026-12-06T12:00:00.000Z" });
		assert.equal(mode(pendingDir), 0o700);
		assert.equal(mode(pending), 0o600);

		const mailboxDir = join(root, "mailbox");
		const inbox = deliverInbox(mailboxDir, 4242, "【微信·a】正文", "wechat:a", { now: new Date("2026-12-06T12:00:00.000Z"), ttlMs: 60_000 });
		assert.equal(mode(join(mailboxDir, "inbox", "4242")), 0o700);
		assert.equal(mode(inbox), 0o600);
		// 跨进程契约（pi-mailbox 读方）：文件名形状与 JSON 字段一个都不能变
		assert.match(inbox.split("/").pop(), /^\d+-\d{6}-[a-z0-9]{4}\.json$/);
		assert.deepEqual(Object.keys(JSON.parse(readFileSync(inbox, "utf8"))).sort(), ["expiresAt", "from", "text", "ts"]);
	});
});

test("sync/context/pending-reply：saveState 落盘的三个 JSON 都是 0600", () => {
	withRoot("save", (root) => {
		const stateDir = join(root, "state");
		const p = gwPaths(stateDir);
		saveState(p, { syncBuf: "buf", contextTokens: { "u@im.wechat": "ctx" }, pending: { slug: "a", at: 1 } });
		for (const file of [p.sync, p.context, join(stateDir, "pending-reply.json")]) {
			assert.equal(mode(file), 0o600, `${file} 应是 0600`);
		}
		assert.deepEqual(JSON.parse(readFileSync(p.context, "utf8")), { "u@im.wechat": "ctx" });
	});
});

test("凭据墓碑：stateDir 0700、credentials.cleared 0600（原来是 0755/0644）", () => {
	withRoot("clear", (root) => {
		const stateDir = join(root, "state");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const res = clearCredentials(stateDir);
		assert.equal(mode(stateDir), 0o700);
		assert.equal(mode(res.marker), 0o600);
	});
});
