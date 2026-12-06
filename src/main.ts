#!/usr/bin/env node
/**
 * pi-wechat-gateway CLI（人用它启停/配对；会话侧由 pi-notify 扩展写 outbox）
 *
 *   pi-wechat-gateway status                     # 服务 + 心跳 + 队列 + 凭据 + 在线会话
 *   pi-wechat-gateway start [--wait=20]          # 启动 systemd 单元，并等心跳变新鲜
 *   pi-wechat-gateway stop
 *   pi-wechat-gateway restart [--wait=20]
 *   pi-wechat-gateway install | uninstall        # 装/卸 systemd 单元与命令行入口
 *   pi-wechat-gateway login [--no-wait]          # 扫码配对（二维码 + 链接）
 *   pi-wechat-gateway logout [--yes]             # 停网关 + 删凭据 + 写墓碑
 *   pi-wechat-gateway send <slug> <text…> [--priority=digest|now|urgent] [--reply]
 *   pi-wechat-gateway drain-once                 # 只跑一轮发送（不起长轮询）
 *   pi-wechat-gateway login | login-status | login-code <数字>   # 底层配对原语
 *   pi-wechat-gateway run                        # 前台跑（systemd ExecStart 用这个）
 */
import { createInterface } from "node:readline/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { gwPaths, loadConfig } from "./config.ts";
import { ensureDirs, writeOutbox } from "./queue.ts";
import { readLogin, sendVerifyCode, startLogin } from "./login.ts";
import { drainOutbox, realDeps, runGateway, type GatewayDeps } from "./gateway.ts";
import { priorityOf } from "./router.ts";
import { renderQr } from "./qr.ts";
import { serveMcp } from "./mcp.ts";
import { buildStatus } from "./status.ts";
import { reportVendorProbe } from "./vendor-probe.ts";
import {
	UNIT,
	clearCredentials,
	readClearedMarker,
	removeClearedMarker,
	systemctl,
	systemdEnabled,
	unitActive,
	unitInstalled,
	waitForLogin,
	waitHealthy,
	type LoginStage,
} from "./ops.ts";

const readJson = (file: string): unknown => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
};

const flagNum = (rest: string[], name: string, fallback: number): number => {
	const hit = rest.find((x) => x.startsWith(`--${name}=`));
	const n = Number(hit?.split("=")[1] ?? "");
	return Number.isFinite(n) && n >= 0 ? n * 1000 : fallback;
};
const hasFlag = (rest: string[], name: string): boolean => rest.includes(`--${name}`) || rest.some((x) => x.startsWith(`--${name}=`));

const HELP = `用法：
  pi-wechat-gateway status                     服务 / 心跳 / 队列 / 凭据 / 在线会话
  pi-wechat-gateway start [--wait=20]          启动（并等心跳变新鲜，秒）
  pi-wechat-gateway stop
  pi-wechat-gateway restart [--wait=20]
  pi-wechat-gateway install | uninstall        systemd 单元 + 命令行入口
  pi-wechat-gateway login [--no-wait]         扫码配对（停网关 → 二维码+链接 → 成功后拉起）
  pi-wechat-gateway logout [--yes]            停网关 + 删凭据（写墓碑，挡住旧插件凭据）
  pi-wechat-gateway send <slug> <text…> [--priority=digest|now|urgent] [--reply]
  pi-wechat-gateway drain-once                 只跑一轮发送
  pi-wechat-gateway login-status | login-code <数字>   配对过程中的状态/验证码
  pi-wechat-gateway run                        前台跑（systemd ExecStart）`;

function tail(file: string, lines = 25): string {
	try {
		const all = fs.readFileSync(file, "utf8").trimEnd().split("\n");
		return all.slice(-lines).join("\n");
	} catch {
		return "";
	}
}

/** 生命周期动作：单元没装就给出明确命令，不让人去猜 systemctl 的错误。 */
async function lifecycle(verb: "start" | "stop" | "restart", rest: string[], heartbeatFile: string): Promise<number> {
	if (!systemdEnabled()) {
		console.error("systemd 被禁用（PI_WECHAT_SYSTEMD=off）：只能 `pi-wechat-gateway run` 前台跑。");
		return 4;
	}
	if (!unitInstalled()) {
		console.error(`没有安装 systemd 单元 ${UNIT}。先跑：pi-wechat-gateway install`);
		return 4;
	}
	const sinceMs = Date.now();
	if (verb === "stop") {
		if (!unitActive()) {
			console.log("网关本来就没在跑。");
			return 0;
		}
		const r = systemctl("stop");
		console.log(r.ok ? "已停止。" : `停止失败：${r.text}`);
		return r.ok ? 0 : 1;
	}
	// 启动限流（start-limit-hit）会让单元停在 failed，后续 start 全是 ExitCode 1；
	// 这里先清一次失败态，避免「restart 报了一行提示就静默停着」（2026-12-05 实踩）。
	systemctl("reset-failed");
	if (verb === "restart") {
		const r = systemctl("restart");
		if (!r.ok) {
			console.error(`重启失败：${r.text}${r.hint ? `\n${r.hint}` : ""}`);
			return 1;
		}
	} else {
		const r = systemctl("start");
		if (!r.ok) {
			console.error(`启动失败：${r.text}${r.hint ? `\n${r.hint}` : ""}`);
			return 1;
		}
	}
	const timeoutMs = flagNum(rest, "wait", 20);
	const h = await waitHealthy(heartbeatFile, { timeoutMs, sinceMs });
	if (h.fresh) {
		console.log(`${verb === "restart" ? "已重启" : "已启动"}：心跳 ${(h.ageMs ?? 0) / 1000}s 前刷新（等了 ${Math.round(h.waitedMs / 1000)}s）。`);
		return 0;
	}
	console.error(`进程起来了，但 ${timeoutMs / 1000}s 内心跳没刷新 —— 看日志：`);
	console.error("  journalctl --user -u pi-wechat-gateway -n 30 --no-pager");
	return 1;
}

function ensureBin(): string {
	const binDir = path.join(os.homedir(), ".local", "bin");
	const link = path.join(binDir, "pi-wechat-gateway");
	const src = fileURLToPath(import.meta.url);
	fs.mkdirSync(binDir, { recursive: true });
	fs.chmodSync(src, 0o755);
	fs.rmSync(link, { force: true });
	fs.symlinkSync(src, link);
	return link;
}

function unitPath(): string {
	return path.join(os.homedir(), ".config", "systemd", "user", UNIT);
}

function install(): number {
	const link = ensureBin();
	const srcUnit = fileURLToPath(new URL("../systemd/" + UNIT, import.meta.url));
	const dest = unitPath();
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(srcUnit, dest);
	const reload = systemctl("daemon-reload", undefined, false);
	const enable = systemctl("enable");
	const out = [reload, enable].find((r) => !r.ok);
	if (out) {
		console.error(`安装未完成：${out.text}${out.hint ? `\n${out.hint}` : ""}`);
		return 1;
	}
	console.log(`命令行：${link}`);
	console.log(`系统单元：${dest}（enabled）`);
	console.log("下一步：pi-wechat-gateway login   # 没配对过就先扫码");
	console.log("        pi-wechat-gateway start");
	return 0;
}

function uninstall(): number {
	if (unitInstalled() && unitActive()) systemctl("stop");
	if (unitInstalled()) systemctl("disable");
	fs.rmSync(unitPath(), { force: true });
	systemctl("daemon-reload", undefined, false);
	fs.rmSync(path.join(os.homedir(), ".local", "bin", "pi-wechat-gateway"), { force: true });
	console.log("已卸载单元与命令行入口（凭据/状态保留在 ~/.pi/wechat，需要彻底清掉用 logout）。");
	return 0;
}

/** 给人看的凭据一览（status 是 JSON；这一行在 login/logout/run 的报错里都要用）。 */
function credentialLine(cfg: ReturnType<typeof loadConfig>): string {
	const cleared = readClearedMarker(cfg.stateDir);
	const src = cfg.token ? cfg.credentialsFile : "无凭据";
	const extra = cleared ? `（${cleared.at ?? "?"} 被 logout 清除）` : "";
	return `凭据：${src}${extra}`;
}

function parseWait(rest: string[]): { wait: boolean; timeoutMs: number } {
	return { wait: hasFlag(rest, "wait"), timeoutMs: flagNum(rest, "wait", 480) };
}

async function loginCommand(cfg: ReturnType<typeof loadConfig>, rest: string[]): Promise<number> {
	const p = gwPaths(cfg.stateDir);
	const wasActive = unitInstalled() && unitActive();
	if (wasActive) {
		const r = systemctl("stop");
		if (!r.ok) {
			console.error(`重配前停网关失败：${r.text}`);
			return 1;
		}
		console.log("已停网关（配对期间绝不能有两个长轮询）。");
	}
	if (cfg.token) console.log(`当前凭据：${cfg.userId}（重新配对会覆盖它）`);
	removeClearedMarker(cfg.stateDir);
	fs.rmSync(path.join(cfg.stateDir, "login.json"), { force: true });
	const { fifo } = startLogin(cfg.stateDir);
	const read = () => readLogin(cfg.stateDir) as LoginStage | null;
	const first = await waitForLogin(read, { timeoutMs: 8000, intervalMs: 500 });
	const login = first.login;
	if (login?.url) {
		const qr = await renderQr(login.url);
		console.log("\n用手机微信扫码（或把链接发到手机打开）：\n");
		if (qr) console.log(qr.replace(/\n+$/, "\n"));
		console.log(`链接：${login.url}`);
		if (login.message) console.log(`说明：${String(login.message).trim()}`);
	} else {
		console.log("配对进程已启动（还在申请二维码）…");
	}
	console.log(`\n手机微信若要求输入数字：pi-wechat-gateway login-code <数字>`);
	console.log(`配对日志：${path.join(cfg.stateDir, "login.log")}`);

	const { wait, timeoutMs } = rest.includes("--no-wait") ? { wait: false, timeoutMs: 0 } : { wait: true, timeoutMs: flagNum(rest, "wait", 480) };
	if (!wait) {
		console.log("\n扫码完成后跑：pi-wechat-gateway start");
		return 0;
	}
	console.log("\n等待扫码…（Ctrl-C 退出，配对进程会自己超时）\n");
	const outcome = await waitForLogin(read, { timeoutMs, intervalMs: 1500 });
	if (outcome.state === "connected") {
		console.log(`配对成功：accountId=${outcome.login?.accountId ?? "?"}`);
		if (unitInstalled()) {
			const sinceMs = Date.now();
			const r = systemctl("start");
			const h = r.ok ? await waitHealthy(p.heartbeat, { timeoutMs: 20_000, sinceMs }) : { fresh: false, ageMs: null, waitedMs: 0 };
			if (h.fresh) {
				console.log(`网关已启动：心跳 ${Math.round((h.ageMs ?? 0) / 1000)}s 前刷新。`);
				return 0;
			}
			console.error("配对成功但网关没起来：journalctl --user -u pi-wechat-gateway -n 30 --no-pager");
			return 1;
		}
		console.log("配对成功；但 systemd 单元未安装，手动跑：pi-wechat-gateway run（或先 install）");
		return 0;
	}
	if (outcome.state === "timeout") {
		console.error(`等扫码超时（${timeoutMs / 1000}s）。重新来：pi-wechat-gateway login`);
	} else {
		console.error(`配对失败：${outcome.login?.stage ?? "?"} ${outcome.login?.message ?? ""}`);
	}
	const log = tail(path.join(cfg.stateDir, "login.log"), 15);
	if (log) console.error(`\n--- login.log 末尾 ---\n${log}`);
	if (wasActive) console.error("\n网关仍是停止状态；重配成功或放弃后再 `pi-wechat-gateway start`。");
	return 1;
}

async function logoutCommand(cfg: ReturnType<typeof loadConfig>, rest: string[]): Promise<number> {
	const yes = hasFlag(rest, "yes") || hasFlag(rest, "y");
	if (!yes) {
		if (!process.stdin.isTTY) {
			console.error("清除凭据要确认：加 --yes（本机没有交互终端）。");
			return 2;
		}
		process.stdout.write("将删除微信凭据与游标（~/.pi/wechat），网关会先停下。输入 yes 继续：");
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		const answer = (await rl.question("")).trim().toLowerCase();
		rl.close();
		if (answer !== "yes" && answer !== "y") {
			console.log("已取消。");
			return 0;
		}
	}
	const active = unitInstalled() && unitActive();
	if (active) {
		const r = systemctl("stop");
		if (!r.ok) {
			console.error(`停网关失败，未动凭据：${r.text}`);
			return 1;
		}
		console.log("已停网关。");
	}
	const hadOwn = fs.existsSync(path.join(cfg.stateDir, "credentials.json"));
	const res = clearCredentials(cfg.stateDir);
	if (res.removed.length) console.log(`已删除：${res.removed.join("、")}`);
	if (!hadOwn) console.log("状态目录里本来没有凭据文件（当前生效的是旧插件那份，已被墓碑挡住，不会再用）。");
	console.log(`墓碑：${res.marker}`);
	console.log(`旧插件凭据仍在原处但已被墓碑挡住：${path.join(os.homedir(), ".pi", "agent", "wechat-assistant", "credentials.json")}`);
	console.log("重新配对：pi-wechat-gateway login");
	return 0;
}

async function main(): Promise<number> {
	const cmd = process.argv[2] ?? "status";
	const rest = process.argv.slice(3);
	const cfg = loadConfig();
	const p = gwPaths(cfg.stateDir);

	if (cmd === "status") {
		console.log(JSON.stringify(buildStatus(cfg), null, 2));
		return 0;
	}

	if (cmd === "start" || cmd === "stop" || cmd === "restart") return lifecycle(cmd, rest, p.heartbeat);
	if (cmd === "install") return install();
	if (cmd === "uninstall") return uninstall();

	if (cmd === "login") return await loginCommand(cfg, rest);
	if (cmd === "logout") return await logoutCommand(cfg, rest);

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
		// 深引第三方 dist/：发不出去就是静默失败，先确认 4 个符号还在（缺即非 0 退出）。
		if (!(await reportVendorProbe())) return 4;
		ensureDirs({ outbox: p.outbox, working: p.working, sent: p.sent, failed: p.failed, pending: p.pending });
		const deps: GatewayDeps = realDeps(p.log, cfg);
		const state = { syncBuf: "", contextTokens: (readJson(p.context) as Record<string, string>) ?? {} };
		const sent = await drainOutbox(cfg, state, deps);
		console.log(`drained: ${sent} 条（看 ${p.sent} / ${p.failed}）`);
		return 0;
	}

	if (cmd === "mcp") {
		// stdio MCP server：stdout 只走 JSON-RPC，日志/诊断一律进 stderr（否则客户端解析器会把日志当协议帧）
		await serveMcp();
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
		console.log(credentialLine(cfg));
		if (!cfg.token) console.log("下一步：pi-wechat-gateway login");
		return cfg.token ? 0 : 3;
	}

	if (cmd === "help" || cmd === "--help" || cmd === "-h") {
		console.log(HELP);
		return 0;
	}

	if (cmd !== "run") {
		console.error(`未知子命令：${cmd}（start|stop|restart|status|install|uninstall|login|logout|send|drain-once|run）`);
		return 2;
	}

	if (!cfg.token || !cfg.userId) {
		console.error(`没有可用凭据（${cfg.credentialsFile}）。先跑：pi-wechat-gateway login`);
		return 3;
	}
	// 启动前置：第三方 SDK 的 4 个符号（getUpdates / sendMessageWeixin / notifyStart / notifyStop）
	// 缺一个就不启动 —— 否则失败姿势是「日志里 poll-failed + 退避 + 收不到消息」。
	if (!(await reportVendorProbe())) return 4;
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
// 命令行走 ~/.local/bin 的符号链接进来：必须 realpath，否则「被直接执行」判不出来（会静默什么都不做）。
// 第二条入口是 npm 包的 bin（`bin/pi-wechat-gateway.mjs`）：它 import 本文件，argv[1] 指向包装器而不是
// 本文件，但那仍然是「人跑这个 CLI」，与 import 自检要区分开。
const selfPath = fileURLToPath(import.meta.url);
const binPath = fileURLToPath(new URL("../bin/pi-wechat-gateway.mjs", import.meta.url));
const invokedDirectly = (() => {
	if (!process.argv[1]) return false;
	const resolveReal = (p: string): string => {
		try {
			return fs.realpathSync(path.resolve(p));
		} catch {
			return path.resolve(p);
		}
	};
	const argv1 = resolveReal(process.argv[1]);
	return argv1 === selfPath || argv1 === binPath;
})();
/**
 * 进程级兜底：未捕获异常 / 未处理的 rejection **记一行 journal 后 exit(1)**。
 *
 * 不吞：吞了主循环就带着坏状态继续跑（长轮询看着活着、实际收不到）；也不静默：systemd 的
 * `StandardError=journal` 收的就是这一行，人能从 `journalctl --user -u pi-wechat-gateway` 看到原因，
 * 再由 `Restart=` 拉起来（unit 注释里写了为什么必须是 always）。
 * 用 `fs.writeSync(2, …)` 而不是 console.error：走向管道时 stderr 是异步的，紧接的 process.exit 会把最后一行丢掉。
 */
function crashLine(kind: string, error: unknown): string {
	const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
	return JSON.stringify({ ts: new Date().toISOString(), kind, error: text });
}

export type CrashHandlerDeps = { log?: (line: string) => void; exit?: (code: number) => void };

export function installCrashHandlers(deps: CrashHandlerDeps = {}): void {
	const log =
		deps.log ??
		((line: string): void => {
			fs.writeSync(2, `${line}\n`);
		});
	const exit = deps.exit ?? ((code: number): never => process.exit(code));
	process.on("uncaughtException", (error) => {
		log(crashLine("uncaught-exception", error));
		exit(1);
	});
	process.on("unhandledRejection", (reason) => {
		log(crashLine("unhandled-rejection", reason));
		exit(1);
	});
}

if (invokedDirectly) {
	installCrashHandlers();
	main()
		.then((code) => process.exit(code))
		.catch((error) => {
			console.error(String(error instanceof Error ? (error.stack ?? error.message) : error));
			process.exit(1);
		});
}

// 供脚本 import（避免 `pi-wechat-gateway send` 之外的重复实现）
export { gwPaths, path };
