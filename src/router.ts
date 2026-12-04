/**
 * 路由：一条微信消息该交给哪个会话。
 * 主键 = 引用回复（出站消息带 `[slug]`，被引用时从 ref_msg 文本里取）；`@slug` 前缀是兜底；
 * 再退到「最近一条 requiresReply 的会话」；全不中 → hub。
 * 纯函数，不发网络、不读盘。
 */
export type Priority = "digest" | "now" | "urgent";
export type Inbound = { text: string; quotedText?: string | null; from?: string };
export type Route = { slug: string | null; reason: "prefix" | "quote" | "pending" | "hub"; body: string };

const SLUG = /^[A-Za-z0-9_.@-]{1,64}$/;
const TAG = /\[([A-Za-z0-9_.@-]{1,64})\]/g;

/** 出站统一加 `[slug]` 前缀：这是引用回复能路由的唯一依据，不要省。 */
export function formatOutbound(slug: string, text: string): string {
	return `[${slug}] ${text}`;
}

/** 从被引用的原文里取最后一个 `[slug]`（正文里也可能出现方括号）。 */
export function slugFromQuote(quoted: string | null | undefined): string | null {
	if (!quoted) return null;
	let last: string | null = null;
	for (const m of quoted.matchAll(TAG)) if (SLUG.test(m[1])) last = m[1];
	return last;
}

export function routeInbound(
	inbound: Inbound,
	ctx: { pendingSlug?: string | null; hubSlug?: string } = {},
): Route {
	const text = String(inbound.text ?? "");
	const trimmed = text.trimStart();
	const m = /^@([A-Za-z0-9_.@-]{1,64})\s+([\s\S]*)$/.exec(trimmed);
	if (m && SLUG.test(m[1])) return { slug: m[1], reason: "prefix", body: m[2].trim() };
	const fromQuote = slugFromQuote(inbound.quotedText);
	if (fromQuote) return { slug: fromQuote, reason: "quote", body: trimmed.trim() };
	if (ctx.pendingSlug) return { slug: ctx.pendingSlug, reason: "pending", body: trimmed.trim() };
	return { slug: ctx.hubSlug ?? "hub", reason: "hub", body: trimmed.trim() };
}

/** 免打扰窗口（含跨零点）：urgent 永远放行，其它只排队。 */
export function inQuietHours(minuteOfDay: number, from: number, to: number): boolean {
	if (from === to) return false;
	// 23:40 -> 07:30 的跨零点形式
	if (from > to) return minuteOfDay >= from || minuteOfDay < to;
	return minuteOfDay >= from && minuteOfDay < to;
}

export function shouldSend(priority: Priority, minuteOfDay: number, quiet: { from: number; to: number }): boolean {
	if (priority === "urgent") return true;
	return !inQuietHours(minuteOfDay, quiet.from, quiet.to);
}

/** 同一 slug 的 digest 合并成一条：返回拼接后的文本（保持时间顺序）。 */
export function mergeDigest(texts: string[]): string {
	return texts.filter((t) => t.trim()).join("\n---\n");
}

export function priorityOf(value: unknown): Priority {
	return value === "urgent" || value === "now" || value === "digest" ? value : "digest";
}
