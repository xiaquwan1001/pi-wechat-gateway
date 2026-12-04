/** 出站队列：会话侧只往 outbox 落一个 JSON，网关是唯一发送者（单通道、可离线排队、崩溃不丢）。 */
import fs from "node:fs";
import path from "node:path";

export type OutboxItem = {
	id: string;
	slug: string;
	cwd?: string;
	sessionId?: string;
	text: string;
	priority?: "digest" | "now" | "urgent";
	requiresReply?: boolean;
	createdAt: string;
};

export function ensureDirs(dirs: Record<string, string>): void {
	for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
}

export function readItem(file: string): OutboxItem | null {
	try {
		const item = JSON.parse(fs.readFileSync(file, "utf8")) as OutboxItem;
		if (!item || typeof item.text !== "string" || typeof item.slug !== "string") return null;
		return item;
	} catch {
		return null;
	}
}

/** 认领（改名进 working）再发：同一文件不会被两个进程发两遍。 */
export function claim(file: string, workingDir: string): { item: OutboxItem; working: string } | null {
	const item = readItem(file);
	if (!item) {
		try {
			fs.renameSync(file, `${file}.bad`);
		} catch {
			/* ignore */
		}
		return null;
	}
	const working = path.join(workingDir, path.basename(file));
	try {
		fs.renameSync(file, working);
	} catch {
		return null; // 别人先认领了
	}
	return { item, working };
}

export function finish(working: string, dir: string, extra: Record<string, unknown> = {}): void {
	try {
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, path.basename(working));
		fs.renameSync(working, target);
		if (Object.keys(extra).length > 0) {
			fs.writeFileSync(target, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(target, "utf8")), ...extra }, null, 2)}\n`);
		}
	} catch {
		/* ignore */
	}
}

export function listOutbox(outboxDir: string): string[] {
	try {
		return fs
			.readdirSync(outboxDir)
			.filter((f) => f.endsWith(".json"))
			.sort()
			.map((f) => path.join(outboxDir, f));
	} catch {
		return [];
	}
}

export function writeOutbox(outboxDir: string, item: OutboxItem): string {
	fs.mkdirSync(outboxDir, { recursive: true });
	const name = `${item.createdAt.replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}.json`;
	const file = path.join(outboxDir, name);
	fs.writeFileSync(file, `${JSON.stringify(item, null, 2)}\n`);
	return file;
}
