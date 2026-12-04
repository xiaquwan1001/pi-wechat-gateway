/**
 * 入站投递：复用 pi-mailbox 的文件信箱（`inbox/<pid>/*.json` + `presence/<pid>.json`），
 * 不新造通道。会话离线时落 pending，等它再出现。
 *
 * 两种「积压」都要能自证时间（2026-12-05 用户反馈：旧消息被投给同目录新会话，看不出是旧的）：
 *   1. 网关在线、目标会话离线 → `pending/<ts>-<rand>.json`，一条一个文件（同名 slug 不再互相覆盖）；
 *   2. 网关自己停机/断网 → getUpdates 补回的历史消息，`create_time_ms` 会被带进正文前缀。
 * 补投时**按投递那一刻重新算年龄**，所以压了几小时的消息一定带「积压」标记。
 */
import fs from "node:fs";
import path from "node:path";
import { formatInbound } from "./router.ts";
import { slugFor } from "./slug.ts";

/** 信箱里躺多久还算「有效」：超过就不投（默认 12 小时）。 */
export const DEFAULT_INBOX_TTL_MS = 12 * 60 * 60_000;

export type Presence = { pid: number; cwd: string; sessionId?: string; boot?: boolean; heartbeatAt?: string };

export function listPresence(presenceDir: string, staleMs = 90_000): Presence[] {
	let files: string[];
	try {
		files = fs.readdirSync(presenceDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const now = Date.now();
	const out: Presence[] = [];
	for (const f of files) {
		try {
			const p = JSON.parse(fs.readFileSync(path.join(presenceDir, f), "utf8")) as Presence;
			const ts = Date.parse(String(p.heartbeatAt ?? "")) || 0;
			if (!p?.pid || !p.cwd) continue;
			if (ts && now - ts > staleMs) continue;
			out.push(p);
		} catch {
			/* ignore broken presence */
		}
	}
	return out;
}

/** slug → 在线会话（同一 slug 多开时取心跳最新的那个）。 */
export function findPidForSlug(presenceDir: string, slug: string): number | null {
	const hits = listPresence(presenceDir).filter((p) => slugFor(p.cwd) === slug);
	if (hits.length === 0) return null;
	hits.sort((a, b) => (Date.parse(b.heartbeatAt ?? "") || 0) - (Date.parse(a.heartbeatAt ?? "") || 0));
	return hits[0].pid;
}

/** `expiresAt` 给 pi-mailbox 用：进程被杀后留在 `inbox/<pid>/` 的旧消息，不该被 pid 复用的新会话当「刚收到」。 */
export function deliverInbox(mailboxDir: string, pid: number, text: string, from: string, opts: { now?: Date; ttlMs?: number } = {}): string {
	const dir = path.join(mailboxDir, "inbox", String(pid));
	fs.mkdirSync(dir, { recursive: true });
	const now = opts.now ?? new Date();
	const ttl = opts.ttlMs ?? DEFAULT_INBOX_TTL_MS;
	// 文件名即投递顺序：pi-mailbox 按文件名排序投递，同一毫秒多条时不能靠随机串定序
	const name = `${Date.now()}-${nextSeq()}-${Math.random().toString(36).slice(2, 6)}.json`;
	const file = path.join(dir, name);
	const payload: Record<string, unknown> = { text, from, ts: now.toISOString() };
	if (ttl > 0) payload.expiresAt = new Date(now.getTime() + ttl).toISOString();
	fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
	return file;
}

/** `text` 是**原始正文**（不带前缀），补投时才加年龄标记；`sentAt` 是微信里的发送时刻。 */
export type PendingItem = { slug: string; text: string; at: string; sentAt?: string };

// 同一毫秒内落多条时靠自增序号定顺序（文件名前缀仍是时间戳，重启后依然可比）
let pendingSeq = 0;
const nextSeq = (): string => String(pendingSeq++).padStart(6, "0");

export function writePending(pendingDir: string, item: PendingItem): string {
	fs.mkdirSync(pendingDir, { recursive: true });
	// 一条一个文件：旧版按 `<slug>.json` 存，同一会话离线期间的第二条会静默顶掉第一条
	const name = `${Date.now()}-${nextSeq()}-${Math.random().toString(36).slice(2, 6)}.json`;
	const file = path.join(pendingDir, name);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(item, null, 2)}\n`);
	fs.renameSync(tmp, file);
	return file;
}

type Loaded = { file: string; item: PendingItem; legacyText?: string };

function loadPending(pendingDir: string): Loaded[] {
	let files: string[];
	try {
		files = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const out: Loaded[] = [];
	for (const f of files) {
		const file = path.join(pendingDir, f);
		try {
			const item = JSON.parse(fs.readFileSync(file, "utf8")) as PendingItem & { text?: string };
			if (!item?.slug || typeof item.text !== "string") continue;
			// 旧格式（`<slug>.json`，无 sentAt）里的 text 已经带了 `【微信·slug】` 前缀：原样投，别二次加
			const legacy = f === `${item.slug}.json` && !item.sentAt;
			out.push({ file, item, legacyText: legacy ? item.text : undefined });
		} catch {
			/* ignore broken pending */
		}
	}
	out.sort((a, b) => (Date.parse(a.item.at) || 0) - (Date.parse(b.item.at) || 0) || a.file.localeCompare(b.file));
	return out;
}

/**
 * 把 pending 投给在线会话（按入队时间升序）。返回投递成功的 slug 列表（可能重复：一条消息一项）。
 * 年龄标记在**投递时**算，所以压得越久标记越明显。
 */
export function drainPending(
	pendingDir: string,
	presenceDir: string,
	mailboxDir: string,
	opts: { now?: Date; staleAfterMs?: number; inboxTtlMs?: number } = {},
): string[] {
	const now = opts.now ?? new Date();
	const delivered: string[] = [];
	for (const { file, item, legacyText } of loadPending(pendingDir)) {
		const pid = findPidForSlug(presenceDir, item.slug);
		if (!pid) continue;
		const text = legacyText ?? formatInbound(item.text, { now, sentAt: item.sentAt ?? item.at, staleAfterMs: opts.staleAfterMs });
		try {
			deliverInbox(mailboxDir, pid, text, `wechat:${item.slug}`, { now, ttlMs: opts.inboxTtlMs });
			fs.rmSync(file, { force: true });
			delivered.push(item.slug);
		} catch {
			/* 写不进去就留着，下一轮再试 */
		}
	}
	return delivered;
}
