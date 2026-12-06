import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deliveryModeOf, type DeliveryMode } from "./deliver.ts";

export type GatewayConfig = {
	baseUrl: string;
	token: string;
	userId: string;
	accountId: string;
	stateDir: string;
	credentialsFile: string;
	credentialCleared: boolean;
	/** 入站落点：mailbox = pi-mailbox 信箱（默认，线上在用）；queue = 只写 stateDir/inbox-queue（不依赖 pi-mailbox）。 */
	delivery: DeliveryMode;
	mailboxDir: string;
	presenceDir: string;
	quietFrom: number; // 分钟数（0-1439）
	quietTo: number;
	throttleMs: number;
	pollTimeoutMs: number;
	requireReplyTtlMs: number;
	/** 超过这个年龄的入站消息按「积压」标注（默认 10 分钟）。 */
	staleAfterMs: number;
	/** 落在信箱里的入站消息多久后失效（默认 12 小时；0 = 不过期）。 */
	inboxTtlMs: number;
	hubSlug: string;
};

const home = () => os.homedir();
const envInt = (name: string, fallback: number): number => {
	// 注意：`Number("") === 0`。旧写法把「没设这个变量」当成 0，于是 throttle/pollTimeout/
	// requireReplyTtl 全部静默变成 0（节流失效、「最近提问」路由直接死掉），2026-12-05 实测才发现。
	const raw = process.env[name];
	if (raw == null || raw.trim() === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const envStr = (name: string, fallback: string): string => process.env[name]?.trim() || fallback;

/**
 * `~` / `~/x` 展开成 `<home>/x`（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；`~user` 不支持，原样返回）。
 * 不展开的话 `PI_MAILBOX_DIR=~/mbox` 在本仓是字面量目录 `<cwd>/~/mbox`，与读方算的不是一个地方。
 */
function expandHomeTilde(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

/**
 * 信箱根（契约 D1，与 pi-mailbox 的 `mailboxRoot()` 同式）：
 *   `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`。
 * `PI_WECHAT_MAILBOX` 降级为只读别名 —— 它曾经是本仓独有的名字，读方不认，
 * 设了就会「入站落进没人轮询的目录」（2026-12-05 审计 §1.1）。
 */
export function mailboxRoot(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
	return expandHomeTilde(
		env.PI_MAILBOX_DIR?.trim() ||
			env.PI_AUTO_MAILBOX_DIR?.trim() ||
			env.PI_WECHAT_MAILBOX?.trim() ||
			path.join(home(), ".pi", "agent", "mailbox"),
	);
}

/** "HH:MM" → 分钟；解析失败回退默认。 */
export function parseClock(value: string, fallbackMin: number): number {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
	if (!m) return fallbackMin;
	const h = Number(m[1]);
	const min = Number(m[2]);
	if (h > 23 || min > 59) return fallbackMin;
	return h * 60 + min;
}

export type Credentials = { token: string; userId: string; baseUrl?: string; accountId?: string };

export function loadCredentials(file: string): Credentials {
	const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	const token = String(raw.token ?? "").trim();
	const userId = String(raw.userId ?? raw.user_id ?? "").trim();
	// 不在这里抛：`login` 子命令本来就是在没有凭据时用的；只有真正要发/收的路径才校验
	return { token, userId, baseUrl: raw.baseUrl ? String(raw.baseUrl) : undefined, accountId: raw.accountId ? String(raw.accountId) : undefined };
}

export function loadConfig(): GatewayConfig {
	const stateDir = envStr("PI_WECHAT_STATE", path.join(home(), ".pi", "wechat"));
	// 优先用网关自己扫码得到的凭据；没有再退回旧插件那份（兼容/过渡）
	const ownCreds = path.join(stateDir, "credentials.json");
	// 有墓碑（`pi-wechat-gateway credentials clear`）就不再退回旧插件凭据：那份可能已解绑，
	// 静默读回来会表现为「清除了却还在轮询 / 一直 -2」，比没有凭据更难查。
	const cleared = fs.existsSync(path.join(stateDir, "credentials.cleared"));
	const credentialsFile = envStr("PI_WECHAT_CREDENTIALS", fs.existsSync(ownCreds) || cleared ? ownCreds : path.join(home(), ".pi", "agent", "wechat-assistant", "credentials.json"));
	const creds = ((): Credentials => {
		try {
			return loadCredentials(credentialsFile);
		} catch {
			return { token: "", userId: "" };
		}
	})();
	const mailboxDir = mailboxRoot();
	return {
		baseUrl: envStr("PI_WECHAT_BASE_URL", creds.baseUrl || "https://ilinkai.weixin.qq.com"),
		token: creds.token,
		userId: creds.userId,
		accountId: creds.accountId ?? "",
		stateDir,
		credentialsFile,
		credentialCleared: cleared,
		delivery: deliveryModeOf(process.env.PI_WECHAT_DELIVER),
		mailboxDir,
		presenceDir: path.join(mailboxDir, "presence"),
		quietFrom: parseClock(envStr("PI_WECHAT_QUIET_FROM", "23:40"), 23 * 60 + 40),
		quietTo: parseClock(envStr("PI_WECHAT_QUIET_TO", "07:30"), 7 * 60 + 30),
		throttleMs: envInt("PI_WECHAT_THROTTLE_MS", 1500),
		pollTimeoutMs: envInt("PI_WECHAT_POLL_TIMEOUT_MS", 35_000),
		requireReplyTtlMs: envInt("PI_WECHAT_REPLY_TTL_MS", 30 * 60_000),
		staleAfterMs: envInt("PI_WECHAT_STALE_AFTER_MS", 10 * 60_000),
		inboxTtlMs: envInt("PI_WECHAT_INBOX_TTL_MS", 12 * 60 * 60_000),
		hubSlug: envStr("PI_WECHAT_HUB_SLUG", "hub"),
	};
}

export function gwPaths(stateDir: string) {
	return {
		outbox: path.join(stateDir, "outbox"),
		working: path.join(stateDir, "working"),
		sent: path.join(stateDir, "sent"),
		failed: path.join(stateDir, "failed"),
		pending: path.join(stateDir, "pending"),
		inboxQueue: path.join(stateDir, "inbox-queue"),
		inboxQueueRead: path.join(stateDir, "inbox-queue-read"),
		sync: path.join(stateDir, "sync.json"),
		context: path.join(stateDir, "context-tokens.json"),
		heartbeat: path.join(stateDir, "heartbeat.json"),
		log: path.join(stateDir, "gateway.log"),
	};
}
