// 回归门禁：import 服务入口绝不能顺手把网关跑起来（2026-12-04 事故）。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");

test("import main.ts 不启动网关、不写状态、秒退", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-import-"));
	const creds = join(root, "creds.json");
	writeFileSync(creds, JSON.stringify({ token: "t", userId: "me" }));
	const stateDir = join(root, "state");
	const started = Date.now();
	const code = await new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			["--input-type=module", "-e", `await import(${JSON.stringify(main)}); console.log("imported")`],
			{ env: { ...process.env, PI_WECHAT_STATE: stateDir, PI_WECHAT_CREDENTIALS: creds }, timeout: 15_000 },
			(error) => resolve(error ? 1 : 0),
		);
		child.stdout?.resume();
		child.stderr?.resume();
	});
	assert.equal(code, 0, "import 应正常退出");
	assert.ok(Date.now() - started < 10_000, "import 不得进入长轮询");
	assert.equal(existsSync(join(stateDir, "heartbeat.json")), false, "不得写心跳（说明没起主循环）");
	const leftovers = existsSync(stateDir) ? readdirSync(stateDir) : [];
	assert.deepEqual(leftovers, [], `不得创建任何网关状态：${leftovers.join(",")}`);
	rmSync(root, { recursive: true, force: true });
});
