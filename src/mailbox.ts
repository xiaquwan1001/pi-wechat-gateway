/**
 * 入站投递：复用 pi-mailbox 的文件信箱（`inbox/<pid>/*.json` + `presence/<pid>.json`），
 * 不新造通道。会话离线时落 pending，等它再出现。
 */
import fs from "node:fs";
import path from "node:path";
import { slugFor } from "./slug.ts";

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

export function deliverInbox(mailboxDir: string, pid: number, text: string, from: string): string {
	const dir = path.join(mailboxDir, "inbox", String(pid));
	fs.mkdirSync(dir, { recursive: true });
	const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
	const file = path.join(dir, name);
	fs.writeFileSync(file, `${JSON.stringify({ text, from, ts: new Date().toISOString() }, null, 2)}\n`);
	return file;
}

export type PendingItem = { slug: string; text: string; at: string; requiresReply?: boolean };

export function writePending(pendingDir: string, item: PendingItem): string {
	fs.mkdirSync(pendingDir, { recursive: true });
	const file = path.join(pendingDir, `${item.slug}.json`);
	fs.writeFileSync(file, `${JSON.stringify(item, null, 2)}\n`);
	return file;
}

export function drainPending(pendingDir: string, presenceDir: string, mailboxDir: string): string[] {
	let files: string[];
	try {
		files = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const delivered: string[] = [];
	for (const f of files) {
		const file = path.join(pendingDir, f);
		try {
			const item = JSON.parse(fs.readFileSync(file, "utf8")) as PendingItem;
			const pid = findPidForSlug(presenceDir, item.slug);
			if (!pid) continue;
			deliverInbox(mailboxDir, pid, item.text, `wechat:${item.slug}`);
			fs.rmSync(file, { force: true });
			delivered.push(item.slug);
		} catch {
			/* ignore */
		}
	}
	return delivered;
}
