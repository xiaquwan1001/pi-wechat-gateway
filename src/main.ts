#!/usr/bin/env node
/**
 * pi-wechat-gateway CLI
 *   pi-wechat-gateway run                 # 前台跑（systemd 用这个）
 *   pi-wechat-gateway status              # 心跳/队列/凭据/在线会话
 *   pi-wechat-gateway send <slug> <text>  # 手写入 outbox（脚本/自测用；会话侧由扩展写文件）
 *   pi-wechat-gateway drain-once          # 只跑一轮发送（不起长轮询）
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { gwPaths, loadConfig } from "./config.ts";
import { ensureDirs, listOutbox, writeOutbox } from "./queue.ts";
import { listPresence } from "./mailbox.ts";
import { readLogin, sendVerifyCode, startLogin } from "./login.ts";
import { drainOutbox, realDeps, runGateway, type GatewayDeps } from "./gateway.ts";
import { priorityOf } from "./router.ts";

const readJson = (file: string): unknown => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
};

async function main(): Promise<number> {
	const cmd = process.argv[2] ?? "run";
	const rest = process.argv.slice(3);
	const cfg = loadConfig();
	const p = gwPaths(cfg.stateDir);

	if (cmd === "status") {
		const heartbeat = readJson(p.heartbeat);
		const login = readLogin(cfg.stateDir);
		const out = {
			credentials: cfg.credentialsFile,
			user: cfg.userId,
			baseUrl: cfg.baseUrl,
			stateDir: cfg.stateDir,
			credentialSource: cfg.token ? cfg.credentialsFile : "(无凭据，先 login)",
			login,
			heartbeat,
			outbox: listOutbox(p.outbox).length,
			online: listPresence(cfg.presenceDir).map((x) => ({ pid: x.pid, cwd: x.cwd })),
			quiet: `${String(Math.floor(cfg.quietFrom / 60)).padStart(2, "0")}:${String(cfg.quietFrom % 60).padStart(2, "0")}–${String(Math.floor(cfg.quietTo / 60)).padStart(2, "0")}:${String(cfg.quietTo % 60).padStart(2, "0")}`,
		};
		console.log(JSON.stringify(out, null, 2));
		return 0;
	}

	if (cmd === "send") {
		const slug = rest[0];
		const flags = rest.filter((x) => x.startsWith("--"));
		const text = rest.slice(1).filter((x) => !x.startsWith("--")).join(" ");
		if (!slug || !text) {
			console.error("用法：pi-wechat-gateway send <slug> <text…> [--priority=digest|now|urgent] [--reply]");
			return 2;
		}
		const priority = priorityOf(flags.find((f) => f.startsWith("--priority="))?.split("=")[1]);
		const file = writeOutbox(p.outbox, {
			id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			slug,
			text,
			priority,
			requiresReply: flags.includes("--reply") || priority === "urgent",
			createdAt: new Date().toISOString(),
		});
		console.log(file);
		return 0;
	}

	if (cmd === "drain-once") {
		ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
		const deps: GatewayDeps = realDeps(p.log, cfg);
		const state = { syncBuf: "", contextTokens: (readJson(p.context) as Record<string, string>) ?? {} };
		const sent = await drainOutbox(cfg, state, deps);
		console.log(`drained: ${sent} 条（看 ${p.sent} / ${p.failed}）`);
		return 0;
	}

	if (cmd === "login") {
		const { pid, fifo } = startLogin(cfg.stateDir);
		console.log(JSON.stringify({ started: true, pid, fifo, loginJson: path.join(cfg.stateDir, "login.json"), log: path.join(cfg.stateDir, "login.log") }));
		return 0;
	}

	if (cmd === "login-status") {
		console.log(JSON.stringify(readLogin(cfg.stateDir), null, 2));
		return 0;
	}

	if (cmd === "login-code") {
		const code = rest[0] ?? "";
		if (!/^\d{2,8}$/.test(code)) {
			console.error("用法：pi-wechat-gateway login-code <手机微信显示的数字>");
			return 2;
		}
		sendVerifyCode(cfg.stateDir, code);
		console.log("验证码已交给配对进程");
		return 0;
	}

	if (cmd === "check-credentials") {
		console.log(`凭据可用：${cfg.credentialsFile}（用户 ${cfg.userId}，${cfg.baseUrl}）`);
		return 0;
	}

	if (cmd !== "run") {
		console.error(`未知子命令：${cmd}（run|status|send|drain-once|check-credentials）`);
		return 2;
	}

	if (!cfg.token || !cfg.userId) {
		console.error(`没有可用凭据（${cfg.credentialsFile}）。先跑：pi-wechat-gateway login`);
		return 3;
	}
	ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	console.log(`pi-wechat-gateway 启动：user=${cfg.userId} state=${cfg.stateDir} 免打扰=${Math.floor(cfg.quietFrom / 60)}:${String(cfg.quietFrom % 60).padStart(2, "0")}→${Math.floor(cfg.quietTo / 60)}:${String(cfg.quietTo % 60).padStart(2, "0")}`);
	await runGateway(cfg, realDeps(p.log, cfg), controller.signal);
	return 0;
}

// 只有被直接执行时才跑：`import('./src/main.ts')`（单测/自检）绝不能顺手拉起真网关。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	main().then((code) => process.exit(code)).catch((error) => {
		console.error(String(error instanceof Error ? error.stack ?? error.message : error));
		process.exit(1);
	});
}

// 供脚本 import（避免 `pi-wechat-gateway send` 之外的重复实现）
export { gwPaths, path };
