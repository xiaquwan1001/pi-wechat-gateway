#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// npm 包的 bin 入口。它只做两件事：注册「擦类型」loader，然后 import 真正的 CLI（src/main.ts）。
//
// 为什么需要这一层：本包源码是 TypeScript，靠 Node 内置的类型剥离直接跑（没有构建步骤）。但 Node 对
// node_modules 下的 .ts 明确拒绝剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），于是
// `bin: src/main.ts` 在 `npm i -g` 之后必崩（2026-12-06 实测，见 test/npm-install.test.mjs）。
// shebang 里的 --disable-warning 只压掉我们自己这次 stripTypeScriptTypes 的 ExperimentalWarning。
import { register } from "node:module";

register("./ts-strip-loader.mjs", import.meta.url);
await import("../src/main.ts");
