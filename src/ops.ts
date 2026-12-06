/**
 * 运维动作（给人用的 CLI 背后那段）：systemd 生命周期 + 凭据清除/刷新。
 *
 * 约定：
 * - 副作用集中在本文件，全部接受可注入的 `Run`，测试里不真动 systemd/网络；
 * - 「清除凭据」必须写墓碑（`credentials.cleared`），否则 `loadConfig` 会退回去读旧插件的死凭据，
 *   看起来像没清干净（2026-12-04 旧 bot 解绑事故：旧凭据还在，静默 session timeout）。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { ensureStateDir, writeStateJson } from "./state-file.ts";

export const UNIT = "pi-wechat-gateway.service";
export const CLEARED_MARKER = "credentials.cleared";

/** 清凭据时要一起作废的东西：凭据 + 新账号游标/上下文 + 上一次配对的中间件。 */
export const CREDENTIAL_ARTIFACTS = [
	"credentials.json",
	"fresh-login.json",
	"sync.json",
	"context-tokens.json",
	"pending-reply.json",
	"login.json",
	"login.log",
] as const;

export type RunResult = { code: number; out: string; err: string };
export type Run = (cmd: string, args: string[], timeoutMs?: number) => RunResult;

export const execRun: Run = (cmd, args, timeoutMs = 30_000) => {
	const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs });
	const err = r.error ? String((r.error as Error).message ?? r.error) : (r.stderr ?? "");
	return { code: r.status ?? (r.error ? 1 : 0), out: r.stdout ?? "", err };
};

export type SysctlResult = { ok: boolean; code: number; text: string; hint?: string };

/**
 * systemd user manager 是**按用户**的，不受 HOME 隔离：单测里一旦真调 systemctl，
 * 就会停掉生产网关（2026-12-04 被 ops.test 的 clear 用例实锤过一次）。
 * 所以测试/沙箱一律 `PI_WECHAT_SYSTEMD=off`，本模块只回报「跳过」。
 */
export function systemdEnabled(): boolean {
	return process.env.PI_WECHAT_SYSTEMD !== "off";
}

/** 跑 `systemctl --user <verb> pi-wechat-gateway.service`，把「单元没装」翻译成人话。 */
export function systemctl(verb: string, run: Run = execRun, withUnit = true): SysctlResult {
	if (!systemdEnabled()) return { ok: true, code: 0, text: `skipped: systemd disabled (PI_WECHAT_SYSTEMD=off) → ${verb}` };
	const r = run("systemctl", withUnit ? ["--user", verb, UNIT] : ["--user", verb]);
	const text = `${r.out}${r.err}`.trim();
	const ok = r.code === 0;
	let hint: string | undefined;
	if (!ok) {
		if (/not found|not loaded|could not be found|No such file/i.test(text)) {
			hint = "单元未安装：先跑 `pi-wechat-gateway install`（会写好 systemd 单元并 enable）";
		} else if (/Failed to connect to bus|No medium found|XDG_RUNTIME_DIR/i.test(text)) {
			hint = "找不到 user systemd 会话：确认当前是登录会话（不要在裸 tty/未登录的 root shell 里跑）";
		} else if (/start-limit-hit|Start request repeated too quickly/i.test(text)) {
			// 短时间内反复 start/restart 会触发 systemd 的启动限流：单元此时是 failed，网关静默停着
			hint = "触发 systemd 启动限流（单元已是 failed）：先 `systemctl --user reset-failed pi-wechat-gateway.service` 再 start";
		}
	}
	return { ok, code: r.code, text, hint };
}

/** 单元是否已安装（LoadState=loaded）。 */
export function unitInstalled(run: Run = execRun): boolean {
	if (!systemdEnabled()) return false;
	const r = run("systemctl", ["--user", "show", "-p", "LoadState", "--value", UNIT]);
	return r.code === 0 && r.out.trim() === "loaded";
}

export function unitActive(run: Run = execRun): boolean {
	if (!systemdEnabled()) return false;
	const r = run("systemctl", ["--user", "is-active", UNIT]);
	return r.code === 0 && r.out.trim() === "active";
}

export type ClearResult = { removed: string[]; missing: string[]; marker: string };

/** 清凭据：删文件 + 写墓碑。调用前应先停网关（否则旧 token 仍在内存里继续轮询）。 */
export function clearCredentials(stateDir: string, now: () => Date = () => new Date()): ClearResult {
	const removed: string[] = [];
	const missing: string[] = [];
	for (const name of CREDENTIAL_ARTIFACTS) {
		const file = path.join(stateDir, name);
		if (fs.existsSync(file)) {
			fs.rmSync(file, { force: true });
			removed.push(name);
		} else {
			missing.push(name);
		}
	}
	const marker = path.join(stateDir, CLEARED_MARKER);
	ensureStateDir(stateDir);
	writeStateJson(marker, { at: now().toISOString(), reason: "cli: credentials clear" });
	return { removed, missing, marker };
}

export function readClearedMarker(stateDir: string): { at?: string } | null {
	try {
		return JSON.parse(fs.readFileSync(path.join(stateDir, CLEARED_MARKER), "utf8")) as { at?: string };
	} catch {
		return null;
	}
}

export function removeClearedMarker(stateDir: string): void {
	fs.rmSync(path.join(stateDir, CLEARED_MARKER), { force: true });
}

export type LoginStage = { stage?: string; url?: string; accountId?: string; message?: string; at?: string };

export type WaitOutcome = { state: "connected" | "failed" | "timeout"; login: LoginStage | null };

/**
 * 轮询 `login.json` 直到扫码流程结束。没有它，`credentials refresh` 就只能让人去 tail 文件。
 * `read`/`sleep`/`now` 都可注入，测试不真等 8 分钟。
 */
export async function waitForLogin(
	read: () => LoginStage | null,
	opts: { timeoutMs: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; onTick?: (l: LoginStage | null) => void } = {
		timeoutMs: 480_000,
	},
): Promise<WaitOutcome> {
	const interval = opts.intervalMs ?? 1500;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const now = opts.now ?? (() => Date.now());
	const deadline = now() + opts.timeoutMs;
	for (;;) {
		const login = read();
		opts.onTick?.(login);
		if (login?.stage === "connected") return { state: "connected", login };
		if (login?.stage === "failed" || login?.stage === "start-failed" || login?.stage === "error") return { state: "failed", login };
		if (now() >= deadline) return { state: "timeout", login };
		await sleep(interval);
	}
}

/** 心跳是否新鲜（默认 90 秒），用来判断 start/restart 真的活过来了。 */
export function heartbeatFresh(heartbeatFile: string, now: () => number = () => Date.now(), maxAgeMs = 90_000): { fresh: boolean; ageMs: number | null; at?: string; ts?: number } {
	try {
		const raw = JSON.parse(fs.readFileSync(heartbeatFile, "utf8")) as { at?: string; pollOkAt?: string };
		const at = raw.pollOkAt ?? raw.at;
		const ts = Date.parse(String(at ?? ""));
		if (!Number.isFinite(ts)) return { fresh: false, ageMs: null, at };
		const ageMs = now() - ts;
		return { fresh: ageMs <= maxAgeMs, ageMs, at, ts };
	} catch {
		return { fresh: false, ageMs: null };
	}
}

/** 等心跳变新鲜（启动后最多等 `timeoutMs`）。 */
export async function waitHealthy(
	heartbeatFile: string,
	opts: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; sinceMs?: number } = {},
): Promise<{ fresh: boolean; ageMs: number | null; waitedMs: number }> {
	const timeoutMs = opts.timeoutMs ?? 20_000;
	const intervalMs = opts.intervalMs ?? 500;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const now = opts.now ?? (() => Date.now());
	const started = now();
	const maxRounds = Math.ceil(timeoutMs / Math.max(1, intervalMs)) + 2;
	for (let round = 0; ; round++) {
		const h = heartbeatFresh(heartbeatFile, now);
		// sinceMs：进程刚起时磁盘上可能还躺着上一个进程 30 秒前的心跳，不能拿它当「已就绪」。
		const afterStart = opts.sinceMs === undefined || (h.ts !== undefined && h.ts >= opts.sinceMs - 2000);
		if (h.fresh && afterStart) return { fresh: true, ageMs: h.ageMs, waitedMs: now() - started };
		if (now() - started >= timeoutMs || round >= maxRounds) return { fresh: false, ageMs: h.ageMs, waitedMs: now() - started };
		await sleep(intervalMs);
	}
}
