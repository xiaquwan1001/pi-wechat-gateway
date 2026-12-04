/** 从旧插件（pi-wechat-assistant）平滑接管的纯函数：游标与 context token 都能平移过来。 */
export type LegacyCursor = { cursor?: string; updatedAt?: string };
export type LegacyTokens = { tokens?: Record<string, string>; lastUserId?: string };

/** 旧的 getUpdates buf（字符串原样）→ 网关 state.syncBuf。 */
export function importCursor(legacy: LegacyCursor | null): string {
	return typeof legacy?.cursor === "string" ? legacy.cursor : "";
}

/**
 * iLink 的 getUpdates buf 是明文 proto，里面带 `<accountId>@im.bot`。
 * 换绑（重新扫码）后旧 buf 属于**另一个 bot 的流**：沿用它的表现是「ret=0、永远 0 条、游标也不动」，
 * 比报错更难查（2026-12-04 实测：新 bot 收不到任何消息，旧 buf 一直在）。
 */
export function botOfCursor(buf: string): string | null {
	const raw = String(buf ?? "");
	if (!raw) return null;
	const found = (text: string): string | null => {
		const m = /([0-9a-f]{6,})@im\.bot/i.exec(text);
		return m ? m[1].toLowerCase() : null;
	};
	// buf 是 base64 的 proto；先按 base64 解，解不动/认不出再看原文（不赌某一种编码）
	if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
		try {
			const decoded = Buffer.from(raw, "base64").toString("utf8");
			const hit = found(decoded);
			if (hit) return hit;
		} catch {
			/* 落回原文 */
		}
	}
	return found(raw);
}

/** 游标是否属于当前 bot。认不出来时返回 true（宁可重放，也别把有效游标丢了）。 */
export function cursorBelongsToBot(buf: string, accountId?: string | null): boolean {
	if (!buf) return true;
	const expected = String(accountId ?? "").split("@")[0].toLowerCase();
	if (!expected) return true;
	const bot = botOfCursor(buf);
	if (!bot) return true;
	return bot === expected;
}

/** 旧的 {tokens:{userId:token}} → 网关的 {userId: token}。 */
export function importContextTokens(legacy: LegacyTokens | null): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [user, token] of Object.entries(legacy?.tokens ?? {})) {
		if (typeof token === "string" && token.trim()) out[user] = token;
	}
	return out;
}
