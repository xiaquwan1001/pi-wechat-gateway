/** 从旧插件（pi-wechat-assistant）平滑接管的纯函数：游标与 context token 都能平移过来。 */
export type LegacyCursor = { cursor?: string; updatedAt?: string };
export type LegacyTokens = { tokens?: Record<string, string>; lastUserId?: string };

/** 旧的 getUpdates buf（字符串原样）→ 网关 state.syncBuf。 */
export function importCursor(legacy: LegacyCursor | null): string {
	return typeof legacy?.cursor === "string" ? legacy.cursor : "";
}

/** 旧的 {tokens:{userId:token}} → 网关的 {userId: token}。 */
export function importContextTokens(legacy: LegacyTokens | null): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [user, token] of Object.entries(legacy?.tokens ?? {})) {
		if (typeof token === "string" && token.trim()) out[user] = token;
	}
	return out;
}
