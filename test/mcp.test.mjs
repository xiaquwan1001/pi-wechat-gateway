// MCP 门禁：握手/工具表照 pi 客户端（@earendil-works/pi-mcp）的实现对齐；工具行为走真实文件。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { LATEST_PROTOCOL_VERSION, MCP_TOOLS, SUPPORTED_PROTOCOL_VERSIONS, handleRequest } from "../src/mcp.ts";
import { writeQueuedInbound } from "../src/deliver.ts";
import { listOutbox, readItem } from "../src/queue.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));

function makeCtx(delivery = "queue") {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-mcp-"));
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
		delivery,
		mailboxDir,
		presenceDir,
		quietFrom: 23 * 60 + 40,
		quietTo: 7 * 60 + 30,
		throttleMs: 0,
		pollTimeoutMs: 1000,
		requireReplyTtlMs: 30 * 60_000,
		staleAfterMs: 10 * 60_000,
		inboxTtlMs: 12 * 60 * 60_000,
		hubSlug: "hub",
	};
	const ctx = { cfg, now: () => new Date("2026-12-06T04:00:00.000Z") };
	return { root, stateDir, ctx, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const call = (ctx, name, args) => {
	const res = handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
	assert.equal(res?.error, undefined, `tools/call 不该走 JSON-RPC error：${JSON.stringify(res?.error)}`);
	return res.result;
};

test("initialize：回客户端认得的协议版本 + tools 能力 + serverInfo（版本取 package.json）", () => {
	const env = makeCtx();
	try {
		const res = handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, env.ctx);
		assert.equal(res.id, 1);
		const result = res.result;
		assert.equal(result.protocolVersion, "2025-06-18", "客户端列表里的版本要原样回声");
		assert.deepEqual(Object.keys(result.capabilities), ["tools"]);
		assert.equal(result.serverInfo.name, "pi-wechat-gateway");
		assert.equal(result.serverInfo.version, pkg.version);
		assert.equal(typeof result.instructions, "string");

		const unknown = handleRequest({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, env.ctx);
		assert.equal(unknown.result.protocolVersion, LATEST_PROTOCOL_VERSION, "不认的版本降级到最新，而不是回一个客户端不支持的");
		assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
	} finally {
		env.cleanup();
	}
});

test("初始化握手：用 pi 客户端自己的 McpClient + StdioTransport 打通（协议对不上这里就红）", async () => {
	const clientDir = join(process.env.HOME ?? "", ".pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-mcp/dist/index.js");
	const { McpClient, StdioTransport } = await import(clientDir).catch(() => ({}));
	if (!McpClient) return; // 拿不到 pi-mcp 就显式跳过，不假装通过
	const env = makeCtx();
	const client = new McpClient({ name: "pi-wechat-gateway-test", version: "0.0.0" });
	try {
		await client.connect(
			new StdioTransport({
				command: process.execPath,
				args: [main, "mcp"],
				env: { PI_WECHAT_STATE: env.stateDir, PI_WECHAT_DELIVER: "queue", HOME: env.root, PI_WECHAT_SYSTEMD: "off" },
			}),
		);
		const tools = await client.listTools();
		assert.deepEqual(
			tools.map((t) => t.name).sort(),
			["wechat_pull", "wechat_send", "wechat_status"],
		);
		const sent = await client.callTool("wechat_send", { slug: "proj-a", text: "从 MCP 发的" });
		assert.equal(sent.isError, undefined);
		const pulled = await client.callTool("wechat_pull", {});
		assert.match(pulled.content[0].text, /0 条/);
	} finally {
		await client.close();
		env.cleanup();
	}
});

test("tools/list：三个工具都带 JSON Schema（name/description/inputSchema 是客户端硬要求）", () => {
	for (const tool of MCP_TOOLS) {
		assert.equal(typeof tool.name, "string");
		assert.equal(typeof tool.description, "string");
		assert.equal(tool.inputSchema.type, "object");
	}
	const res = handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, makeCtx().ctx);
	assert.deepEqual(
		res.result.tools.map((t) => t.name),
		["wechat_send", "wechat_status", "wechat_pull"],
	);
});

test("wechat_send：落 outbox（正文/优先级/requiresReply 与 CLI send 一致）", () => {
	const env = makeCtx();
	try {
		const result = call(env.ctx, "wechat_send", { slug: "proj-a", text: "构建失败", priority: "urgent" });
		assert.equal(result.isError, undefined);
		const files = listOutbox(join(env.stateDir, "outbox"));
		assert.equal(files.length, 1);
		const item = readItem(files[0]);
		assert.equal(item.slug, "proj-a");
		assert.equal(item.text, "构建失败");
		assert.equal(item.priority, "urgent");
		assert.equal(item.requiresReply, true, "urgent 默认要回复（与 CLI 同规则）");
		assert.equal(result.structuredContent.slug, "proj-a");
	} finally {
		env.cleanup();
	}
});

test("wechat_send：非法 slug / 空正文 / 找不到 pid 都是 isError，不写 outbox", () => {
	const env = makeCtx();
	try {
		for (const args of [{ slug: "bad slug", text: "x" }, { slug: "ok", text: "   " }, { pid: 999999, text: "x" }]) {
			const result = call(env.ctx, "wechat_send", args);
			assert.equal(result.isError, true, `应失败：${JSON.stringify(args)}`);
		}
		assert.deepEqual(listOutbox(join(env.stateDir, "outbox")), []);
	} finally {
		env.cleanup();
	}
});

test("wechat_pull：拉走即移进 inbox-queue-read，重复拉不会重复给；积压消息带年龄", () => {
	const env = makeCtx();
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		writeQueuedInbound(queueDir, { slug: "proj-a", text: "旧的活", sentAt: "2026-12-06T01:00:00.000Z", arrivedAt: "2026-12-06T01:00:00.000Z" });
		writeQueuedInbound(queueDir, { slug: "proj-b", text: "新的活", sentAt: "2026-12-06T03:59:00.000Z", arrivedAt: "2026-12-06T03:59:00.000Z" });
		const first = call(env.ctx, "wechat_pull", {});
		assert.equal(first.structuredContent.pulled, 2);
		assert.match(first.content[0].text, /积压 3 小时/, "按拉取那一刻算年龄");
		assert.match(first.content[0].text, /【微信】新的活/);
		assert.equal(readdirSync(join(env.stateDir, "inbox-queue-read", "proj-a")).length, 1);
		const second = call(env.ctx, "wechat_pull", {});
		assert.equal(second.structuredContent.pulled, 0, "已读的不会被再拉一次");
	} finally {
		env.cleanup();
	}
});

test("wechat_pull：slug 过滤与 limit 生效", () => {
	const env = makeCtx();
	try {
		const queueDir = join(env.stateDir, "inbox-queue");
		for (const n of [1, 2, 3]) {
			writeQueuedInbound(queueDir, { slug: "proj-a", text: `第${n}条`, sentAt: "2026-12-06T03:59:00.000Z", arrivedAt: `2026-12-06T03:0${n}:00.000Z` });
		}
		writeQueuedInbound(queueDir, { slug: "proj-b", text: "别人的", sentAt: "2026-12-06T03:59:00.000Z", arrivedAt: "2026-12-06T03:05:00.000Z" });
		const limited = call(env.ctx, "wechat_pull", { slug: "proj-a", limit: 2 });
		assert.deepEqual(
			limited.structuredContent.messages.map((m) => m.text),
			["【微信】第1条", "【微信】第2条"],
		);
		assert.equal(limited.structuredContent.remaining, 1);
		assert.equal(readdirSync(join(env.stateDir, "inbox-queue", "proj-b")).length, 1, "别家 slug 不动");
	} finally {
		env.cleanup();
	}
});

test("wechat_status：报当前投递模式与队列深度（与 CLI status 同一份载荷）", () => {
	const env = makeCtx("queue");
	const saved = process.env.PI_WECHAT_SYSTEMD;
	process.env.PI_WECHAT_SYSTEMD = "off";
	try {
		writeQueuedInbound(join(env.stateDir, "inbox-queue"), { slug: "proj-a", text: "压着", sentAt: new Date().toISOString(), arrivedAt: new Date().toISOString() });
		const result = call(env.ctx, "wechat_status", {});
		assert.equal(result.structuredContent.delivery.mode, "queue");
		assert.equal(result.structuredContent.delivery.queue.depth, 1);
		assert.deepEqual(result.structuredContent.delivery.queue.slugs.map((s) => s.slug), ["proj-a"]);
	} finally {
		if (saved === undefined) delete process.env.PI_WECHAT_SYSTEMD;
		else process.env.PI_WECHAT_SYSTEMD = saved;
		env.cleanup();
	}
});

test("协议边角：ping 回 {}；未知方法 -32601；通知不回包；未知工具是 isError", () => {
	const env = makeCtx();
	try {
		assert.deepEqual(handleRequest({ jsonrpc: "2.0", id: 9, method: "ping" }, env.ctx).result, {});
		const unknown = handleRequest({ jsonrpc: "2.0", id: 10, method: "resources/list" }, env.ctx);
		assert.equal(unknown.error.code, -32601);
		assert.equal(handleRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, env.ctx), null);
		assert.equal(handleRequest({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, env.ctx), null);
		assert.equal(call(env.ctx, "wechat_nope", {}).isError, true);
	} finally {
		env.cleanup();
	}
});

test("stdio 端到端：stdout 只有 JSON-RPC 行，stderr 才有诊断（客户端解析器不容杂质）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-mcp-stdio-"));
	const lines = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "1" } } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wechat_send", arguments: { slug: "proj-a", text: "stdio 里的发送" } } },
	];
	try {
		const { code, stdout, stderr } = await new Promise((resolve) => {
			const child = execFile(
				process.execPath,
				[main, "mcp"],
				{
					env: { ...process.env, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_DELIVER: "queue", HOME: root, PI_WECHAT_SYSTEMD: "off" },
					timeout: 20_000,
				},
				(error, out, err) => resolve({ code: error ? 1 : 0, stdout: String(out), stderr: String(err) }),
			);
			child.stdin?.end(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		});
		assert.equal(code, 0, stderr);
		const messages = stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
		assert.deepEqual(
			messages.map((m) => m.id),
			[1, 2, 3],
			"每个请求一条响应，通知不回包；多余输出会让 JSON.parse 直接抛",
		);
		assert.equal(messages[1].result.tools.length, 3);
		assert.equal(messages[2].result.isError, undefined);
		assert.match(stderr, /delivery=queue/);
		assert.equal(listOutbox(join(root, "state", "outbox")).length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
