/**
 * stdio MCP server（子命令 `pi-wechat-gateway mcp`）：把网关的两条文件通道暴露成 MCP 工具。
 *
 * 协议按 pi 客户端（`@earendil-works/pi-mcp@1.8.0`）的实现对齐，零新增依赖：
 *   - stdio 分帧 = **换行分隔的 JSON-RPC 2.0**（`dist/transports/lines.js`：按 `\n` 切、容忍 `\r`），
 *     不是 LSP 的 `Content-Length` 头；
 *   - 握手是 `initialize` → 结果必须是 `{ protocolVersion, capabilities, serverInfo{name,version} }`，
 *     且 `protocolVersion` 必须落在客户端的 `SUPPORTED_PROTOCOL_VERSIONS` 里
 *     （`dist/protocol/types.js`：2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05），随后客户端发
 *     `notifications/initialized`；
 *   - `tools/list` 每项 `{ name, description, inputSchema }`；`tools/call` 结果 `{ content: [{type:"text",text}] }`
 *     （`content` 缺失/非数组会被客户端判为 Invalid MCP tools/call result）；
 *   - 客户端的 `ping` 要答 `{}`。
 *
 * 与 daemon 的协作**只通过文件**：发送 = 往 `<stateDir>/outbox` 落一个 JSON（daemon 是唯一发送者）；
 * 拉取 = 把 `<stateDir>/inbox-queue/<slug>/*.json` 原子 rename 进 `inbox-queue-read/`。
 * 本文件不 import 网关的运行时状态（无长轮询、无内存态），两个进程可以各自重启。
 */
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

import { gwPaths, loadConfig, type GatewayConfig } from "./config.ts";
import { claimQueuedInbound, listQueuedInbound } from "./deliver.ts";
import { listPresence } from "./mailbox.ts";
import { writeOutbox } from "./queue.ts";
import { formatInbound, priorityOf } from "./router.ts";
import { slugFor } from "./slug.ts";
import { buildStatus } from "./status.ts";

/** 客户端 `SUPPORTED_PROTOCOL_VERSIONS` 的原样副本：答一个它不认的版本会让握手直接失败。 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const SERVER_NAME = "pi-wechat-gateway";
const SERVER_INSTRUCTIONS =
	"微信网关：wechat_send 把消息发到用户微信，wechat_pull 拉取入站队列（拉走即标记已读），wechat_status 看服务/队列/凭据状态。";

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;

export type JsonRpcId = string | number | null;
export type McpRequest = { jsonrpc?: string; id?: JsonRpcId; method?: string; params?: Record<string, unknown> };
export type McpResponse = { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: { code: number; message: string } };
export type McpContext = { cfg: GatewayConfig; now: () => Date };

const pkgVersion = (): string => {
	try {
		return String((JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0");
	} catch {
		return "0.0.0";
	}
};

const textResult = (text: string, structuredContent?: Record<string, unknown>, isError = false): Record<string, unknown> => ({
	content: [{ type: "text", text }],
	...(structuredContent ? { structuredContent } : {}),
	...(isError ? { isError: true } : {}),
});

const SLUG = /^[A-Za-z0-9_.@-]{1,64}$/;

export const MCP_TOOLS = [
	{
		name: "wechat_send",
		description: "把一条消息发到用户微信（经网关 outbox，网关负责节流/免打扰/重试）。给 slug 或 pid 之一，再给 text。",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "会话 slug（如 proj-a）；与 pid 二选一" },
				pid: { type: "integer", description: "在线会话的进程号（pi-mailbox presence）；与 slug 二选一" },
				text: { type: "string", description: "消息正文；出站会加 [slug] 前缀（引用回复靠它路由）" },
				priority: { type: "string", enum: ["digest", "now", "urgent"], description: "默认 digest：免打扰窗口内排队，urgent 永远发" },
				reply: { type: "boolean", description: "true = 把该会话记为「最近提问」，用户不带前缀直接回也回到它" },
			},
			required: ["text"],
			anyOf: [{ required: ["slug"] }, { required: ["pid"] }],
		},
	},
	{
		name: "wechat_status",
		description: "网关状态：systemd 单元/心跳/凭据/入站投递模式与队列深度/outbox/pending/在线会话（JSON）。",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "wechat_pull",
		description: "拉取入站队列（PI_WECHAT_DELIVER=queue 模式下的消息）。拉走的条目移进 inbox-queue-read/，不会重复投递。",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "只拉这个 slug 的消息" },
				limit: { type: "integer", description: "最多拉几条，默认 20" },
			},
		},
	},
] as const;

function resolveSlug(args: Record<string, unknown>, cfg: GatewayConfig): string {
	const slug = typeof args.slug === "string" ? args.slug.trim() : "";
	if (slug) {
		if (!SLUG.test(slug)) throw new Error(`slug 不合法：${slug}（只允许 [A-Za-z0-9_.@-]，≤64）`);
		return slug;
	}
	const pid = Number(args.pid);
	if (!Number.isInteger(pid) || pid <= 0) throw new Error("需要 slug 或 pid（正整数）之一");
	const hit = listPresence(cfg.presenceDir).find((p) => p.pid === pid);
	// 只有 mailbox 模式才有人写 presence；queue 模式下 pid 无从映射，直接说清楚而不是猜
	if (!hit) throw new Error(`没有 pid=${pid} 的在线会话（presence 由 pi-mailbox 写；queue 模式请直接用 slug）`);
	return slugFor(hit.cwd);
}

function toolSend(ctx: McpContext, args: Record<string, unknown>): Record<string, unknown> {
	const text = typeof args.text === "string" ? args.text.trim() : "";
	if (!text) throw new Error("text 不能为空");
	const slug = resolveSlug(args, ctx.cfg);
	const priority = priorityOf(args.priority);
	const item = {
		id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		slug,
		text,
		priority,
		requiresReply: args.reply === true || priority === "urgent",
		createdAt: ctx.now().toISOString(),
	};
	const file = writeOutbox(gwPaths(ctx.cfg.stateDir).outbox, item);
	return textResult(`已入队（slug=${slug}, priority=${priority}）：${file}`, { file, slug, priority });
}

function toolPull(ctx: McpContext, args: Record<string, unknown>): Record<string, unknown> {
	const p = gwPaths(ctx.cfg.stateDir);
	const now = ctx.now();
	const rawLimit = Number(args.limit);
	const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 20;
	const only = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : null;
	const queued = listQueuedInbound(p.inboxQueue).filter((e) => only === null || e.slug === only);
	const messages: Array<{ slug: string; text: string; sentAt: string; arrivedAt: string; file: string }> = [];
	for (const entry of queued.slice(0, limit)) {
		const claimed = claimQueuedInbound(entry, p.inboxQueueRead);
		if (!claimed) continue; // 另一个消费者先拉走了
		messages.push({
			slug: entry.slug,
			// 积压前缀在**拉取这一刻**算：网关停机/消费方没起来时，等待时长不会被藏掉
			text: formatInbound(entry.item.text, { now, sentAt: entry.item.sentAt, staleAfterMs: ctx.cfg.staleAfterMs }),
			sentAt: entry.item.sentAt,
			arrivedAt: entry.item.arrivedAt,
			file: claimed,
		});
	}
	const remaining = Math.max(0, queued.length - messages.length);
	const hint = ctx.cfg.delivery === "queue" ? "" : `（当前投递模式是 ${ctx.cfg.delivery}，队列里通常没有东西）`;
	const body = messages.length
		? `${messages.map((m) => `[${m.slug}] ${m.text}`).join("\n")}\n---\n拉了 ${messages.length} 条，剩 ${remaining} 条${hint}`
		: `0 条${hint}`;
	return textResult(body, { pulled: messages.length, remaining, messages });
}

function toolStatus(ctx: McpContext): Record<string, unknown> {
	const status = buildStatus(ctx.cfg);
	return textResult(JSON.stringify(status, null, 2), status);
}

export function callTool(name: string, args: Record<string, unknown>, ctx: McpContext): Record<string, unknown> {
	try {
		if (name === "wechat_send") return toolSend(ctx, args);
		if (name === "wechat_pull") return toolPull(ctx, args);
		if (name === "wechat_status") return toolStatus(ctx);
		return textResult(`未知工具：${name}（有 ${MCP_TOOLS.map((t) => t.name).join(" / ")}）`, undefined, true);
	} catch (error) {
		// 工具层失败按 MCP 约定放在 isError 里，不走 JSON-RPC error（否则客户端会当协议故障重连）
		return textResult(String(error instanceof Error ? error.message : error), undefined, true);
	}
}

/** 一条 JSON-RPC 消息 → 一条响应（通知返回 null）。纯函数，测试直接调。 */
export function handleRequest(msg: McpRequest, ctx: McpContext): McpResponse | null {
	const id = msg.id ?? null;
	const method = String(msg.method ?? "");
	const params = msg.params ?? {};
	const reply = (result: unknown): McpResponse => ({ jsonrpc: "2.0", id, result });
	const fail = (code: number, message: string): McpResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

	if (!method) return id === null ? null : fail(JSON_RPC_INVALID_REQUEST, "缺少 method");

	if (method === "initialize") {
		const asked = String(params.protocolVersion ?? "");
		return reply({
			protocolVersion: (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL_VERSION,
			capabilities: { tools: {} },
			serverInfo: { name: SERVER_NAME, version: pkgVersion() },
			instructions: SERVER_INSTRUCTIONS,
		});
	}
	if (method === "ping") return reply({});
	if (method === "tools/list") return reply({ tools: MCP_TOOLS });
	if (method === "tools/call") {
		const name = String(params.name ?? "");
		if (!name) return fail(JSON_RPC_INVALID_PARAMS, "tools/call 缺少 name");
		const args = (params.arguments ?? {}) as Record<string, unknown>;
		return reply(callTool(name, args, ctx));
	}

	// 通知（无 id）：initialized / cancelled 之类，不需要回包
	if (id === null) return null;
	return fail(JSON_RPC_METHOD_NOT_FOUND, `不支持的方法：${method}`);
}

/** stdio 主循环：按换行读 stdin、按换行写 stdout。stdout 上除了 JSON-RPC 一个字都不能有。 */
export async function serveMcp(opts: { cfg?: GatewayConfig; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {}): Promise<void> {
	const cfg = opts.cfg ?? loadConfig();
	const input = opts.input ?? process.stdin;
	const output = opts.output ?? process.stdout;
	const ctx: McpContext = { cfg, now: () => new Date() };
	process.stderr.write(`pi-wechat-gateway mcp: state=${cfg.stateDir} delivery=${cfg.delivery}\n`);

	let buffer = "";
	// decoder 而不是 String(chunk)：一个汉字可能被切成两个 chunk，直接 toString 会得到两个替换符
	const decoder = new StringDecoder("utf8");
	const handleLine = (line: string): void => {
		if (!line.trim()) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: JSON_RPC_PARSE_ERROR, message: `JSON 解析失败：${String(error)}` } })}\n`);
			return;
		}
		if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) {
			output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: JSON_RPC_INVALID_REQUEST, message: "只接受单条 JSON-RPC 对象" } })}\n`);
			return;
		}
		const response = handleRequest(parsed as McpRequest, ctx);
		if (response) output.write(`${JSON.stringify(response)}\n`);
	};

	for await (const chunk of input) {
		buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			const line = buffer.slice(0, at).replace(/\r$/, "");
			buffer = buffer.slice(at + 1);
			handleLine(line);
		}
	}
	buffer += decoder.end();
	// 关闭时残留的半条消息按解析失败处理：静默丢弃会让客户端一直等
	if (buffer.trim()) handleLine(buffer);
}
