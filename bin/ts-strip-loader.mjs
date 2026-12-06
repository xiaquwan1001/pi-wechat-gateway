// 让「装在 node_modules 里的 .ts」也能跑：Node 内置的类型剥离明确拒绝 node_modules 下的文件
// （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），而本包的入口就是 src/main.ts（单一源码，没有构建步骤）。
// 这里用官方 API node:module 的 stripTypeScriptTypes 自己擦掉类型，Node 就不再走那条内部路径。
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export async function load(url, context, nextLoad) {
	if (!url.endsWith(".ts")) return nextLoad(url, context);
	const source = await readFile(new URL(url), "utf8");
	return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
}
