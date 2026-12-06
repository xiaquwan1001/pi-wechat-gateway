/**
 * 网关主循环：**唯一**持有 iLink 长轮询的进程。
 *
 *   微信 → 路由（引用/前缀/最近提问/hub）→ 会话信箱（pi-mailbox inbox）
 *   会话 → outbox 文件 → 网关发送（节流、免打扰、失败重试）
 *
 * 协议原语来自腾讯官方 `@tencent-weixin/openclaw-weixin`（MIT）的纯协议模块；
 * 我们不复用它的 OpenClaw channel/monitor 层（那层绑宿主 dispatch）。
 */
import fs from "node:fs";
import path from "node:path";

import type { GatewayConfig } from "./config.ts";
import { gwPaths } from "./config.ts";
import { ensureDirs, listOutbox, claim, finish, readItem, type OutboxItem } from "./queue.ts";
import { cursorBelongsToBot, importContextTokens, importCursor, type LegacyCursor, type LegacyTokens } from "./migrate.ts";
import { deliverInbox, drainPending, findPidForSlug, writePending } from "./mailbox.ts";
import { formatInbound, formatOutbound, mergeDigest, priorityOf, routeInbound, shouldSend, trustedSentAt, type Priority } from "./router.ts";

const MAX_ATTEMPTS = 3;

export type WeixinMsg = {
	from_user_id?: string;
	item_list?: Array<Record<string, unknown>>;
	context_token?: string;
	create_time_ms?: number;
	message_id?: string;
};

export type GatewayState = { syncBuf: string; contextTokens: Record<string, string>; pending?: { slug: string; at: number } };

export type GatewayDeps = {
	getUpdates: (p: { baseUrl: string; token: string; get_updates_buf: string; timeoutMs: number; abortSignal?: AbortSignal }) => Promise<{ msgs?: WeixinMsg[]; get_updates_buf?: string; ret?: number; errmsg?: string }>;
	/** 上线/下线握手：iLink 要求 bot 先 announce，否则 sendmessage 会回 `ret=-2 prepare failed`。 */
	notifyStart?: () => Promise<unknown>;
	notifyStop?: () => Promise<unknown>;
	sendText: (p: { to: string; text: string; opts: { baseUrl: string; token: string; contextToken: string; timeoutMs: number } }) => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
	now: () => Date;
	log: (kind: string, fields?: Record<string, unknown>) => void;
};

// ---------------------------------------------------------------- 纯解析

function itemText(item: Record<string, unknown>): string {
	const t = item.type;
	const textItem = item.text_item as { text?: unknown } | undefined;
	if (t === 1 && textItem?.text != null) return String(textItem.text);
	const voice = item.voice_item as { text?: unknown } | undefined;
	if (t === 3 && voice?.text) return String(voice.text);
	if (t === 2) return "[图片]";
	if (t === 5) return "[视频]";
	if (t === 4) return "[文件]";
	return "";
}

export function bodyOf(msg: WeixinMsg): string {
	for (const item of msg.item_list ?? []) {
		const text = itemText(item);
		if (text) return text;
	}
	return "";
}

/**
 * 消息的真实发送时刻（ms）：消息级 `create_time_ms` 缺失时用 item 级的。
 * 两个都没有/都不可信就返回 null，调用方退回「收到时刻」。
 */
export function sentAtOf(msg: WeixinMsg, now: Date): number | null {
	const top = trustedSentAt(msg.create_time_ms, now);
	if (top !== null) return top;
	for (const item of msg.item_list ?? []) {
		const t = trustedSentAt(item.create_time_ms, now);
		if (t !== null) return t;
	}
	return null;
}

/** 引用回复的原文：优先 ref_msg.title，其次 ref_msg.message_item 的文本。 */
export function quoteOf(msg: WeixinMsg): string | null {
	for (const item of msg.item_list ?? []) {
		const ref = item.ref_msg as { title?: unknown; message_item?: Record<string, unknown> } | undefined;
		if (!ref) continue;
		if (ref.title && String(ref.title).trim()) return String(ref.title);
		if (ref.message_item) return itemText(ref.message_item) || null;
	}
	return null;
}

// ---------------------------------------------------------------- 状态持久化

/** 首次启动（网关自己的 state 为空）时，从旧插件平移游标与 context token，避免重放/首条发不出去。 */
function loadLegacyState(): { syncBuf: string; contextTokens: Record<string, string> } {
	const legacyDir = process.env.PI_WECHAT_LEGACY_DIR?.trim() || path.join(process.env.HOME ?? "", ".pi", "agent", "wechat-assistant");
	const read = <T>(name: string): T | null => {
		try {
			return JSON.parse(fs.readFileSync(path.join(legacyDir, name), "utf8")) as T;
		} catch {
			return null;
		}
	};
	return {
		syncBuf: importCursor(read<LegacyCursor>("cursor.json")),
		contextTokens: importContextTokens(read<LegacyTokens>("context-tokens.json")),
	};
}

/**
 * 读游标/上下文，并把「属于别的 bot 的游标」丢掉。
 * 换绑后复用旧游标 = ret=0、零消息、游标不动（静默瘫痪），必须靠 buf 里的 accountId 认出来。
 */
export function resolveState(
	p: ReturnType<typeof gwPaths>,
	accountId?: string | null,
	legacyOverride?: { syncBuf: string; contextTokens: Record<string, string> } | null,
): { state: GatewayState; dropped: string[] } {
	const read = <T>(file: string): T | null => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8")) as T;
		} catch {
			return null;
		}
	};
	const sync = read<{ buf?: string }>(p.sync);
	const ctx = read<Record<string, string>>(p.context);
	const pending = read<{ slug?: string; at?: number }>(path.join(path.dirname(p.sync), "pending-reply.json"));
	const dropped: string[] = [];

	let syncBuf = sync?.buf ?? "";
	if (syncBuf && !cursorBelongsToBot(syncBuf, accountId)) {
		dropped.push("sync-cursor");
		syncBuf = "";
	}
	let contextTokens = ctx ?? null;
	if (sync === null && ctx === null) {
		const legacy = legacyOverride ?? loadLegacyState();
		if (legacy.syncBuf && !cursorBelongsToBot(legacy.syncBuf, accountId)) {
			// 旧插件的游标属于旧 bot；旧 context token 同理不可用（会话级密钥）
			dropped.push("legacy-cursor", "legacy-context");
		} else {
			syncBuf = legacy.syncBuf;
			contextTokens = legacy.contextTokens;
		}
	}
	return {
		state: {
			syncBuf,
			contextTokens: contextTokens ?? {},
			pending: pending?.slug && typeof pending.at === "number" ? { slug: pending.slug, at: pending.at } : undefined,
		},
		dropped,
	};
}

function saveJson(file: string, value: unknown): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* ignore */
	}
}

export function saveState(p: ReturnType<typeof gwPaths>, state: GatewayState): void {
	saveJson(p.sync, { buf: state.syncBuf });
	saveJson(p.context, state.contextTokens);
	saveJson(path.join(path.dirname(p.sync), "pending-reply.json"), state.pending ?? {});
}

// ---------------------------------------------------------------- 入站

export function handleInbound(cfg: GatewayConfig, msg: WeixinMsg, state: GatewayState, deps: GatewayDeps): { slug: string; file: string } | null {
	const text = bodyOf(msg).trim();
	if (!text) return null;
	const from = String(msg.from_user_id ?? "");
	if (from && from !== cfg.userId) {
		// 换绑/多账号时最常见的「发了没反应」：消息来自另一个 bot 会话。留痕，别让它静默消失。
		const mask = (v: string) => (v.length > 12 ? `${v.slice(0, 6)}…${v.slice(-4)}` : v);
		deps.log("inbound-dropped", { reason: "from-mismatch", from: mask(from), expect: mask(cfg.userId) });
		return null;
	}
	if (msg.context_token) state.contextTokens[from || "default"] = msg.context_token;

	const pendingFresh = state.pending && deps.now().getTime() - state.pending.at < cfg.requireReplyTtlMs ? state.pending.slug : null;
	const route = routeInbound({ text, quotedText: quoteOf(msg), from }, { pendingSlug: pendingFresh, hubSlug: cfg.hubSlug });
	if (!route.slug) return null;
	const now = deps.now();
	// 发送时刻优先用消息自带的 create_time_ms（网关停机后补回的历史消息靠它认年龄），不可信才用收到时刻
	const sentAtMs = sentAtOf(msg, now);
	const sentAt = new Date(sentAtMs ?? now.getTime());
	const body = formatInbound(route.body, { now, sentAt, staleAfterMs: cfg.staleAfterMs });
	const p = gwPaths(cfg.stateDir);
	const pid = findPidForSlug(cfg.presenceDir, route.slug);
	let file: string;
	if (pid) {
		file = deliverInbox(cfg.mailboxDir, pid, body, `wechat:${route.slug}`, { now, ttlMs: cfg.inboxTtlMs });
	} else {
		// 存原始正文 + 发送时刻：投递时按当时年龄重算前缀（不会把压了一晚的消息当刚发的）
		file = writePending(p.pending, { slug: route.slug, text: route.body, at: now.toISOString(), sentAt: sentAt.toISOString() });
	}
	// 定向回复（引用/前缀）消费掉「最近提问」；落到 hub 则保持
	if (route.reason === "quote" || route.reason === "prefix") state.pending = undefined;
	deps.log("inbound", {
		slug: route.slug,
		reason: route.reason,
		pill: pid ?? "pending",
		chars: route.body.length,
		ageMs: Math.max(0, now.getTime() - sentAt.getTime()),
	});
	return { slug: route.slug, file };
}

// ---------------------------------------------------------------- 出站

function minuteOf(now: Date): number {
	return now.getHours() * 60 + now.getMinutes();
}

export async function drainOutbox(cfg: GatewayConfig, state: GatewayState, deps: GatewayDeps): Promise<number> {
	const p = gwPaths(cfg.stateDir);
	ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
	const quiet = { from: cfg.quietFrom, to: cfg.quietTo };
	let sent = 0;
	const digests: Array<{ item: OutboxItem; working: string }> = [];

	for (const file of listOutbox(p.outbox)) {
		const peek = readItem(file);
		if (!peek) {
			fs.renameSync(file, `${file}.bad`);
			continue;
		}
		const priority: Priority = priorityOf(peek.priority);
		if (!shouldSend(priority, minuteOf(deps.now()), quiet)) continue;
		const claimed = claim(file, p.working);
		if (!claimed) continue;
		if (priority === "digest") {
			digests.push(claimed);
			continue;
		}
		await sendOne(cfg, state, deps, claimed.item, claimed.working);
		sent += 1;
	}

	if (digests.length > 0) {
		const text = mergeDigest(digests.map((d) => formatOutbound(d.item.slug, d.item.text)));
		try {
			await deps.sendText({ to: cfg.userId, text, opts: { baseUrl: cfg.baseUrl, token: cfg.token, contextToken: state.contextTokens[cfg.userId] ?? "", timeoutMs: 30_000 } });
			for (const d of digests) {
				finish(d.working, p.sent, { sentAt: new Date().toISOString(), merged: digests.length });
				if (d.item.requiresReply) state.pending = { slug: d.item.slug, at: deps.now().getTime() };
			}
			sent += 1;
			deps.log("sent", { merged: digests.length });
		} catch (error) {
			for (const d of digests) requeueOrFail(p, d.working, error);
			deps.log("send-failed", { merged: digests.length, error: String(error) });
		}
	}
	return sent;
}

function requeueOrFail(p: ReturnType<typeof gwPaths>, working: string, error: unknown): void {
	const item = readItem(working);
	const attempts = Number((item as unknown as { attempts?: number })?.attempts ?? 0) + 1;
	if (attempts >= MAX_ATTEMPTS) {
		finish(working, p.failed, { error: String(error), attempts });
		return;
	}
	// 放回 outbox，下次再试（保留文件名，避免乱序）
	try {
		fs.writeFileSync(working, `${JSON.stringify({ ...(item ?? {}), attempts, lastError: String(error) }, null, 2)}\n`);
		fs.renameSync(working, path.join(p.outbox, path.basename(working)));
	} catch {
		/* ignore */
	}
}

async function sendOne(cfg: GatewayConfig, state: GatewayState, deps: GatewayDeps, item: OutboxItem, working: string): Promise<void> {
	const p = gwPaths(cfg.stateDir);
	const text = formatOutbound(item.slug, item.text);
	try {
		await deps.sendText({ to: cfg.userId, text, opts: { baseUrl: cfg.baseUrl, token: cfg.token, contextToken: state.contextTokens[cfg.userId] ?? "", timeoutMs: 30_000 } });
		finish(working, p.sent, { sentAt: new Date().toISOString() });
		if (item.requiresReply) state.pending = { slug: item.slug, at: deps.now().getTime() };
		deps.log("sent", { slug: item.slug, priority: priorityOf(item.priority), chars: text.length });
		await deps.sleep(cfg.throttleMs);
	} catch (error) {
		requeueOrFail(p, working, error);
		deps.log("send-failed", { slug: item.slug, error: String(error) });
	}
}

// ---------------------------------------------------------------- 主循环

/**
 * 上游 `sendMessageWeixin` 的成功契约：`{ messageId: string, serverMessageId?: string }`，失败直接 throw。
 * 我们深引的是 `dist/**`（无 exports 保证），返回体一旦改名不能当成功——把它变成响亮的 send-failed。
 */
export function assertSendResult(result: unknown): void {
	if (!result || typeof result !== "object" || typeof (result as { messageId?: unknown }).messageId !== "string") {
		throw new Error(`sendMessageWeixin 返回体不符合预期（缺 messageId）：${JSON.stringify(result)?.slice(0, 200)}`);
	}
}

export function realDeps(logFile: string, cfg?: GatewayConfig): GatewayDeps {
	const cfgBaseUrl = () => cfg?.baseUrl ?? "";
	const cfgToken = () => cfg?.token ?? "";
	const log = (kind: string, fields: Record<string, unknown> = {}): void => {
		try {
			fs.mkdirSync(path.dirname(logFile), { recursive: true });
			fs.appendFileSync(logFile, `${JSON.stringify({ ts: new Date().toISOString(), kind, ...fields })}\n`);
		} catch {
			/* ignore */
		}
	};
	return {
		async notifyStart() {
			const mod = await import("@tencent-weixin/openclaw-weixin/dist/src/api/api.js");
			return mod.notifyStart({ baseUrl: cfgBaseUrl(), token: cfgToken() });
		},
		async notifyStop() {
			const mod = await import("@tencent-weixin/openclaw-weixin/dist/src/api/api.js");
			return mod.notifyStop({ baseUrl: cfgBaseUrl(), token: cfgToken() });
		},
		async getUpdates(params) {
			const mod = await import("@tencent-weixin/openclaw-weixin/dist/src/api/api.js");
			return mod.getUpdates(params) as never;
		},
		async sendText(params) {
			const mod = await import("@tencent-weixin/openclaw-weixin/dist/src/messaging/send.js");
			const result: unknown = await mod.sendMessageWeixin(params as never);
			assertSendResult(result);
			return result;
		},
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: () => new Date(),
		log,
	};
}

export async function runGateway(cfg: GatewayConfig, deps: GatewayDeps, signal?: AbortSignal): Promise<void> {
	const p = gwPaths(cfg.stateDir);
	ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
	const { state, dropped } = resolveState(p, cfg.accountId);
	if (dropped.length) deps.log("state-reset", { dropped, accountId: cfg.accountId });
	let backoff = 1000;
	let lastPollOk = 0;

	// 上线握手：失败不阻断（离线模式仍可收消息），但一定要记录下来
	try {
		await deps.notifyStart?.();
		deps.log("notify-start", {});
	} catch (error) {
		deps.log("notify-start-failed", { error: String(error) });
	}

	while (!signal?.aborted) {
		try {
			const resp = await deps.getUpdates({ baseUrl: cfg.baseUrl, token: cfg.token, get_updates_buf: state.syncBuf, timeoutMs: cfg.pollTimeoutMs, abortSignal: signal });
			if (typeof resp.ret === "number" && resp.ret !== 0) {
				deps.log("poll-rejected", { ret: resp.ret, errmsg: resp.errmsg });
				await deps.sleep(Math.min(backoff, 10_000));
				backoff = Math.min(backoff * 2, 60_000);
				continue;
			}
			if (typeof resp.get_updates_buf === "string" && resp.get_updates_buf) state.syncBuf = resp.get_updates_buf;
			lastPollOk = Date.now();
			backoff = 1000;
			if ((resp.msgs ?? []).length > 0) deps.log("poll-msgs", { n: resp.msgs!.length });
			for (const msg of resp.msgs ?? []) handleInbound(cfg, msg, state, deps);
			saveState(p, state);
		} catch (error) {
			const message = String(error);
			deps.log("poll-failed", { error: message });
			if (/SESSION_EXPIRED|-14\b/.test(message)) {
				// 凭据失效：不要空转（同官方语义：先暂停，等人工重扫码）
				deps.log("session-expired", { hint: "重新扫码/更新 credentials.json 后重启网关" });
				saveJson(p.heartbeat, { at: new Date().toISOString(), state: "session-expired" });
				return;
			}
			await deps.sleep(backoff);
			backoff = Math.min(backoff * 2, 30_000);
			continue;
		}

		const sent = await drainOutbox(cfg, state, deps);
		saveState(p, state);
		const delivered = drainPending(p.pending, cfg.presenceDir, cfg.mailboxDir, {
			now: deps.now(),
			staleAfterMs: cfg.staleAfterMs,
			inboxTtlMs: cfg.inboxTtlMs,
		});
		saveJson(p.heartbeat, {
			at: new Date().toISOString(),
			pid: process.pid,
			pollOkAt: lastPollOk ? new Date(lastPollOk).toISOString() : null,
			sent,
			pendingDelivered: delivered,
			pendingOutbox: listOutbox(p.outbox).length,
			pendingReply: state.pending ?? null,
		});
		await deps.sleep(300);
	}
	try {
		await deps.notifyStop?.();
	} catch {
		/* 下线握手失败不影响退出 */
	}
	deps.log("stopped", {});
}
