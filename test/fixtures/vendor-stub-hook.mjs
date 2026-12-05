// 把深引的第三方 `@tencent-weixin/openclaw-weixin/dist/**` 换成只剩 getUpdates 的桩，
// 用来证明「缺符号 ⇒ 网关不启动、非 0 退出」这条响亮的失败路径（真包在 CI 里可能没装/换版）。
// 用法：node --import ./test/fixtures/vendor-stub-hook.mjs src/main.ts run
import { registerHooks } from "node:module";

const STUB_URL = "pi-wechat-stub:vendor";
const STUB_SOURCE = `
export async function getUpdates() {
	return { ret: 0, msgs: [] };
}
`;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith("@tencent-weixin/openclaw-weixin/dist/")) {
			return { url: STUB_URL, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === STUB_URL) return { format: "module", source: STUB_SOURCE, shortCircuit: true };
		return nextLoad(url, context);
	},
});
