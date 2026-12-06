/**
 * `status` 的载荷：CLI（`pi-wechat-gateway status`）与 MCP（`wechat_status`）共用同一份，
 * 免得两个入口对「当前模式 / 队列深度」各有一套说法。
 */
import fs from "node:fs";
import path from "node:path";

import { gwPaths, type GatewayConfig } from "./config.ts";
import { queueDepth } from "./deliver.ts";
import { readLogin } from "./login.ts";
import { listPresence } from "./mailbox.ts";
import { heartbeatFresh, readClearedMarker, unitActive, unitInstalled, UNIT } from "./ops.ts";
import { listOutbox } from "./queue.ts";

const readJson = (file: string): unknown => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
};

export function buildStatus(cfg: GatewayConfig): Record<string, unknown> {
	const p = gwPaths(cfg.stateDir);
	const installed = unitInstalled();
	const hb = heartbeatFresh(p.heartbeat);
	return {
		service: { unit: UNIT, installed, active: installed && unitActive() },
		heartbeat: readJson(p.heartbeat),
		heartbeatFresh: hb.fresh,
		heartbeatAgeSec: hb.ageMs === null ? null : Math.round(hb.ageMs / 1000),
		credentials: {
			file: cfg.credentialsFile,
			user: cfg.userId,
			baseUrl: cfg.baseUrl,
			cleared: readClearedMarker(cfg.stateDir),
			ok: Boolean(cfg.token),
		},
		login: readLogin(cfg.stateDir),
		// 入站落点：mailbox 要 pi-mailbox 的 presence 才知道投给谁；queue 只看队列深度（不需要 presence）
		delivery: { mode: cfg.delivery, queue: queueDepth(p.inboxQueue) },
		outbox: listOutbox(p.outbox).length,
		// 收不到消息时先看这里：路由命中了但目标会话不在名册（pi-mailbox presence）就会停在这
		// 每条带 slug 与等了多久：压在 pending 里一夜的消息会被当「积压」补投
		pending: (() => {
			try {
				return fs
					.readdirSync(p.pending)
					.filter((f) => f.endsWith(".json"))
					.map((f) => {
						try {
							const item = JSON.parse(fs.readFileSync(path.join(p.pending, f), "utf8")) as { slug?: string; at?: string; sentAt?: string };
							const at = Date.parse(String(item.sentAt ?? item.at ?? "")) || 0;
							return { slug: item.slug ?? f.replace(/\.json$/, ""), ageSec: at ? Math.round((Date.now() - at) / 1000) : null };
						} catch {
							return { file: f };
						}
					});
			} catch {
				return [];
			}
		})(),
		online: listPresence(cfg.presenceDir).map((x) => ({ pid: x.pid, cwd: x.cwd })),
		quiet: `${String(Math.floor(cfg.quietFrom / 60)).padStart(2, "0")}:${String(cfg.quietFrom % 60).padStart(2, "0")}–${String(Math.floor(cfg.quietTo / 60)).padStart(2, "0")}:${String(cfg.quietTo % 60).padStart(2, "0")}`,
	};
}
