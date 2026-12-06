/**
 * 入站投递适配器：网关只负责把消息路由到 slug，落点由 `PI_WECHAT_DELIVER` 决定。
 *
 *   mailbox（默认）pi-mailbox 文件信箱：会话在线进 `inbox/<pid>/`，离线落 `pending/`。
 *                 线上 systemd 服务正在跑的就是这条，不能改默认值。
 *   queue         `stateDir/inbox-queue/<slug>/<到达毫秒>-<seq>-<rand>.json`：**不读 presence**，
 *                 消费方（MCP `wechat_pull` 或任何读文件的程序）自己拉走；拉走 = 原子 rename 到
 *                 `inbox-queue-read/`，两个消费者抢同一条也只会有一个人拿到。
 *
 * 两种模式都只写自己那份文件，进程之间没有共享内存：daemon 与 MCP server 只通过文件协作。
 */
import fs from "node:fs";
import path from "node:path";

import type { GatewayConfig } from "./config.ts";
import { drainPending, findPidForSlug, deliverInbox, writePending } from "./mailbox.ts";
import { formatInbound } from "./router.ts";

export type DeliveryMode = "mailbox" | "queue";

/** 认不出来的值一律回 mailbox：默认值错了会直接改掉线上行为。 */
export function deliveryModeOf(value: unknown): DeliveryMode {
	return String(value ?? "").trim().toLowerCase() === "queue" ? "queue" : "mailbox";
}

export type DeliveryOutcome = { file: string; via: "inbox" | "pending" | "queue" };

/**
 * 投递一条已路由的入站消息。`text` 是**原始正文**（不带前缀）：
 * mailbox 直接投时按此刻年龄加前缀；离线和 queue 都存原文，由消费方在投递那一刻重算（积压标记才不会说谎）。
 */
export function deliverInbound(
	cfg: Pick<GatewayConfig, "delivery" | "stateDir" | "presenceDir" | "mailboxDir" | "inboxTtlMs" | "staleAfterMs">,
	msg: { slug: string; text: string; now: Date; sentAt: Date },
): DeliveryOutcome {
	if (cfg.delivery === "queue") {
		const file = writeQueuedInbound(path.join(cfg.stateDir, "inbox-queue"), {
			slug: msg.slug,
			text: msg.text,
			sentAt: msg.sentAt.toISOString(),
			arrivedAt: msg.now.toISOString(),
		});
		return { file, via: "queue" };
	}
	const pid = findPidForSlug(cfg.presenceDir, msg.slug);
	if (pid) {
		const body = formatInbound(msg.text, { now: msg.now, sentAt: msg.sentAt, staleAfterMs: cfg.staleAfterMs });
		return { file: deliverInbox(cfg.mailboxDir, pid, body, `wechat:${msg.slug}`, { now: msg.now, ttlMs: cfg.inboxTtlMs }), via: "inbox" };
	}
	return { file: writePending(path.join(cfg.stateDir, "pending"), { slug: msg.slug, text: msg.text, at: msg.now.toISOString(), sentAt: msg.sentAt.toISOString() }), via: "pending" };
}

/** mailbox 模式的补投（会话上线后把 pending 送进信箱）；queue 模式没有 pending 概念。 */
export function drainDelivered(cfg: GatewayConfig, now: Date): string[] {
	if (cfg.delivery !== "mailbox") return [];
	return drainPending(path.join(cfg.stateDir, "pending"), cfg.presenceDir, cfg.mailboxDir, {
		now,
		staleAfterMs: cfg.staleAfterMs,
		inboxTtlMs: cfg.inboxTtlMs,
	});
}

// ---------------------------------------------------------------- queue 落盘

/** `text` 是原始正文；`sentAt` 是微信里的发送时刻，`arrivedAt` 是网关收到/落盘时刻。 */
export type QueuedInbound = { slug: string; text: string; sentAt: string; arrivedAt: string };

export type QueuedEntry = { file: string; slug: string; item: QueuedInbound };

// 同一毫秒落多条时靠自增序号定顺序（文件名以到达毫秒开头，重启后仍然可比）
let queueSeq = 0;
const nextSeq = (): string => String(queueSeq++).padStart(6, "0");

export function writeQueuedInbound(queueDir: string, item: QueuedInbound): string {
	const dir = path.join(queueDir, item.slug);
	fs.mkdirSync(dir, { recursive: true });
	const name = `${Date.parse(item.arrivedAt) || Date.now()}-${nextSeq()}-${Math.random().toString(36).slice(2, 6)}.json`;
	const file = path.join(dir, name);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(item, null, 2)}\n`);
	fs.renameSync(tmp, file);
	return file;
}

/** 队列里的消息，按到达时间升序（跨 slug 也按到达时间排）。坏文件跳过，不阻塞其它消息。 */
export function listQueuedInbound(queueDir: string): QueuedEntry[] {
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(queueDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."));
	} catch {
		return [];
	}
	const out: QueuedEntry[] = [];
	for (const dir of dirs) {
		let files: string[];
		try {
			files = fs.readdirSync(path.join(queueDir, dir.name)).filter((f) => f.endsWith(".json"));
		} catch {
			continue;
		}
		for (const f of files) {
			const file = path.join(queueDir, dir.name, f);
			try {
				const item = JSON.parse(fs.readFileSync(file, "utf8")) as QueuedInbound;
				if (!item?.slug || typeof item.text !== "string") continue;
				out.push({ file, slug: item.slug, item });
			} catch {
				/* 坏文件跳过：一条垃圾不该挡住整个队列 */
			}
		}
	}
	out.sort((a, b) => (Date.parse(a.item.arrivedAt) || 0) - (Date.parse(b.item.arrivedAt) || 0) || a.file.localeCompare(b.file));
	return out;
}

/** 拉走一条：rename 进 `readDir/<slug>/`。并发下只有一个调用者能成功（rename 是原子的）。 */
export function claimQueuedInbound(entry: QueuedEntry, readDir: string): string | null {
	const dir = path.join(readDir, entry.slug);
	fs.mkdirSync(dir, { recursive: true });
	const target = path.join(dir, path.basename(entry.file));
	try {
		fs.renameSync(entry.file, target);
		return target;
	} catch {
		return null; // 别人先拉走了
	}
}

export type QueueDepth = { depth: number; slugs: Array<{ slug: string; count: number; oldestAgeSec: number | null }> };

/** status 用：队列深度 + 每个 slug 最新一条等了多久（压着没人拉的消息要看得出来）。 */
export function queueDepth(queueDir: string, now: number = Date.now()): QueueDepth {
	const byslug = new Map<string, { count: number; oldest: number | null }>();
	for (const entry of listQueuedInbound(queueDir)) {
		const at = Date.parse(entry.item.arrivedAt);
		const cur = byslug.get(entry.slug) ?? { count: 0, oldest: null };
		cur.count += 1;
		if (Number.isFinite(at) && (cur.oldest === null || at < cur.oldest)) cur.oldest = at;
		byslug.set(entry.slug, cur);
	}
	return {
		depth: [...byslug.values()].reduce((n, v) => n + v.count, 0),
		slugs: [...byslug.entries()]
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([slug, v]) => ({ slug, count: v.count, oldestAgeSec: v.oldest === null ? null : Math.max(0, Math.round((now - v.oldest) / 1000)) })),
	};
}
