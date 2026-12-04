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

/** 入站统一前缀。落点会话已经是按 slug 路由过的，正文里再带 slug 只是噪音。 */
export const INBOUND_TAG = "【微信】";

/** 超过这个年龄才当「积压」标出来：同一次对话里的正常回复不会等这么久。 */
export const DEFAULT_STALE_AFTER_MS = 10 * 60_000;

export function ageText(ms: number): string {
	const min = Math.floor(Math.max(0, ms) / 60_000);
	if (min < 60) return `${Math.max(1, min)} 分钟`;
	const hours = Math.floor(min / 60);
	if (hours < 24) return `${hours} 小时`;
	return `${Math.floor(hours / 24)} 天`;
}

/** 本机时区 `MM-DD HH:MM`（跨天也认得出来是哪天发的）。 */
export function stampText(at: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * 入站正文的前缀。**积压消息必须自报年龄**：网关停机/会话离线期间攒下的消息，
 * 补投时已经是「旧指令」，模型与人都得先看见时间再决定要不要执行（否则会照昨天的指令干活）。
 */
export function formatInbound(
	body: string,
	opts: { now: Date; sentAt?: Date | string | number | null; staleAfterMs?: number },
): string {
	const staleAfter = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
	const sent = opts.sentAt == null ? null : opts.sentAt instanceof Date ? opts.sentAt : new Date(opts.sentAt);
	if (!sent || Number.isNaN(sent.getTime())) return `${INBOUND_TAG}${body}`;
	const age = opts.now.getTime() - sent.getTime();
	if (age < staleAfter) return `${INBOUND_TAG}${body}`;
	return `【微信·积压 ${ageText(age)}（${stampText(sent)} 发出）→ 先确认是否仍要执行】${body}`;
}

/**
 * 消息自带的发送时刻是否可信（`create_time_ms`）。
 * 不可信就返回 null，让调用方用「收到时刻」兜底：宁可少标一次积压，也不能把正常消息标成旧的。
 */
export function trustedSentAt(createTimeMs: unknown, now: Date): number | null {
	const ms = Number(createTimeMs);
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const nowMs = now.getTime();
	// 单位可能是秒，也可能是毫秒；再排除明显偏差（未来 5 分钟 / 14 天前）
	const asMs = ms > 1e12 ? ms : ms * 1000;
	if (asMs > nowMs + 5 * 60_000) return null;
	if (asMs < nowMs - 14 * 24 * 60 * 60_000) return null;
	return asMs;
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
