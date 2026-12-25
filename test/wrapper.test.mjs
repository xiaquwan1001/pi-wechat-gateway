// 薄封装门禁：真实 `npm pack` 后按安装态跑 .bin 转发；skill 与实现包逐字对拍；包里不许混入实现源码。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));

const run = (cmd, args, opts = {}) =>
	new Promise((resolve) => {
		try {
			execFile(cmd, args, { cwd: repo, timeout: 120_000, ...opts }, (error, stdout, stderr) =>
				resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
		} catch (error) {
			resolve({ code: -1, stdout: "", stderr: String(error) });
		}
	});

const parseVersion = (value) => {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(value));
	assert.ok(m, `不是合法 semver：${JSON.stringify(value)}`);
	return [Number(m[1]), Number(m[2]), Number(m[3])];
};
const cmp = (a, b) => {
	for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
	return 0;
};
const satisfiesCaret = (version, range) => {
	const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(String(range));
	assert.ok(m, `依赖范围必须是 caret：${JSON.stringify(range)}`);
	const lower = [Number(m[1]), Number(m[2]), Number(m[3])];
	const upper = lower[0] > 0 ? [lower[0] + 1, 0, 0] : lower[1] > 0 ? [0, lower[1] + 1, 0] : [0, 0, lower[2] + 1];
	const v = parseVersion(version);
	return cmp(v, lower) >= 0 && cmp(v, upper) < 0;
};

/** 本地实现包目录：开发机是兄弟 checkout；CI 单仓时用 npm install 出来的依赖。 */
function implementationSource(tag) {
	const candidates = [
		join(repo, "..", "wechat-gateway"),
		join(repo, "node_modules", "wechat-gateway-cli"),
	];
	for (const dir of candidates) {
		if (existsSync(join(dir, "package.json"))) return dir;
	}
	throw new Error(`找不到 wechat-gateway-cli 源码/依赖（试过：${candidates.join(", ")}）`);
}

test("清单：pi 包面、bin 表、无实现源码、依赖下限满足实现包当前版本", () => {
	assert.equal(manifest.name, "pi-wechat-gateway");
	assert.ok(manifest.keywords.includes("pi-package"), "缺 pi-package keyword（pi.dev 包列表不收录）");
	assert.deepEqual(manifest.pi?.skills, ["./skills"], "必须声明 pi.skills 指向本地 skill 拷贝");
	assert.ok(existsSync(join(repo, "skills", "wechat-gateway", "SKILL.md")), "skill 文件缺失");
	assert.deepEqual(
		Object.keys(manifest.bin).sort(),
		["notify-wechat", "pi-wechat-gateway", "wechat-gateway", "wechat-send"],
		"bin 表必须覆盖新命令与旧别名",
	);
	for (const rel of Object.values(manifest.bin)) assert.ok(existsSync(join(repo, rel)), `bin 目标不存在：${rel}`);
	assert.equal(manifest.dependencies?.["wechat-gateway-cli"] !== undefined, true, "缺 wechat-gateway-cli 依赖");
	// 薄封装：发布文件面不得出现 src/、vendor/、systemd/（那些只在实现包）
	for (const forbidden of ["src", "systemd"]) assert.equal(manifest.files.includes(forbidden), false, `files 不得含 ${forbidden}`);
	assert.equal(existsSync(join(repo, "src")), false, "实现源码不许回流本仓");
	const implDir = implementationSource("manifest");
	const implVersion = JSON.parse(readFileSync(join(implDir, "package.json"), "utf8")).version;
	assert.equal(
		satisfiesCaret(implVersion, manifest.dependencies["wechat-gateway-cli"]),
		true,
		`本地实现包 ${implVersion} 不满足声明范围 ${manifest.dependencies["wechat-gateway-cli"]}`,
	);
});

const assertSkillEqual = (local, upstream) =>
	assert.equal(local, upstream, "skills/wechat-gateway/SKILL.md 与 wechat-gateway-cli 不一致");

test("skill 与实现包逐字一致（实现包改文档后本仓忘同步即红）", () => {
	const implDir = implementationSource("skill");
	const local = readFileSync(join(repo, "skills", "wechat-gateway", "SKILL.md"), "utf8");
	const upstream = readFileSync(join(implDir, "skills", "wechat-gateway", "SKILL.md"), "utf8");
	assert.ok(local.trim().length > 100, "skill 内容为空夹具，对拍无意义");
	assertSkillEqual(local, upstream);
});

/** 把 pack 出来的 tarball 按 npm 的布局装进临时 prefix，并接上实现包依赖。 */
async function installTarball(tag) {
	const root = mkdtempSync(join(tmpdir(), `pi-wx-wrapper-${tag}-`));
	const prefix = join(root, "p");
	const packed = await run("npm", ["pack", "--pack-destination", root, "--silent"]);
	const tarballs = readdirSync(root).filter((f) => f.endsWith(".tgz"));
	assert.equal(packed.code === 0 && tarballs.length === 1, true, `npm pack 失败（${packed.code}）：${packed.stderr}`);
	const tgz = join(root, tarballs[0]);

	const installed = await run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline", tgz]);
	let how = "npm install --offline";
	if (installed.code !== 0) {
		how = "tarball 解包 + 依赖软链（离线不可用）";
		const nm = join(prefix, "node_modules");
		mkdirSync(join(nm, ".bin"), { recursive: true });
		const unpack = await run("tar", [
			"-xzf",
			tgz,
			"-C",
			nm,
			"--strip-components",
			"1",
			"--one-top-level=pi-wechat-gateway",
		]);
		assert.equal(unpack.code, 0, `解包失败：${unpack.stderr}`);
		symlinkSync(implementationSource(tag), join(nm, "wechat-gateway-cli"));
		for (const [name, rel] of Object.entries(manifest.bin)) {
			const target = join(nm, "pi-wechat-gateway", rel);
			const link = join(nm, ".bin", name);
			symlinkSync(target, link);
			chmodSync(target, 0o755);
		}
		process.stderr.write(`[wrapper.test] 用了降级路径：${how}\n`);
	}
	return { root, prefix, tgz, how };
}

test("打包门禁：npm pack → 安装态 4 个 bin 真转发到实现包（退出码/输出/旧别名）", async () => {
	const { root, prefix, tgz } = await installTarball("bins");
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	const env = { ...process.env, HOME: home, WECHAT_GATEWAY_SYSTEMD: "off" };
	const binDir = join(prefix, "node_modules", ".bin");
	try {
		const tarballFiles = (
			await new Promise((resolve) => {
				execFile("tar", ["-tzf", tgz], { timeout: 20_000 }, (error, stdout) => resolve(String(stdout)));
			})
		)
			.split("\n")
			.filter(Boolean)
			.map((l) => l.replace(/^[^/]+\//, ""));
		assert.equal(tarballFiles.some((f) => f.startsWith("src/") || f.startsWith("systemd/")), false, "tarball 混入了实现文件");
		assert.equal(tarballFiles.some((f) => f === "skills/wechat-gateway/SKILL.md"), true, "tarball 缺 skill");

		const g = await run(join(binDir, "wechat-gateway"), ["--help"], { env, cwd: root });
		assert.equal(g.code, 0, `wechat-gateway --help 应退出 0：${g.stderr}`);
		assert.match(g.stdout, /wechat-gateway status/);

		const alias = await run(join(binDir, "pi-wechat-gateway"), ["--help"], { env, cwd: root });
		assert.equal(alias.code, 0, `pi-wechat-gateway 旧别名应转发：${alias.stderr}`);
		assert.equal(alias.stdout, g.stdout, "旧别名输出应与新命令一致");

		const bogus = await run(join(binDir, "wechat-gateway"), ["bogus-subcommand"], { env, cwd: root });
		assert.equal(bogus.code, 2, "未知子命令的退出码 2 必须原样透传");
		assert.match(bogus.stderr, /未知子命令/);

		const send = await run(join(binDir, "wechat-send"), ["--help"], { env, cwd: root });
		assert.equal(send.code, 0, `wechat-send --help 应退出 0：${send.stderr}`);
		assert.match(send.stdout, /用法：wechat-send/);

		const notify = await run(join(binDir, "notify-wechat"), ["--help"], { env, cwd: root });
		assert.equal(notify.code, 0, `notify-wechat --help 应退出 0：${notify.stderr}`);
		assert.match(notify.stdout, /用法：notify-wechat/);

		const status = await run(join(binDir, "wechat-gateway"), ["status"], { env, cwd: root });
		assert.equal(status.code, 0, `wechat-gateway status 应退出 0：${status.stderr}`);
		assert.equal(JSON.parse(status.stdout).credentials.ok === false || JSON.parse(status.stdout).credentials.ok === true, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("阴性控制：实现包依赖缺失 ⇒ 转发 bin 退出 1 并指出 wechat-gateway-cli（不得静默成功）", async () => {
	const { root, prefix } = await installTarball("missing-dep");
	try {
		const dep = join(prefix, "node_modules", "wechat-gateway-cli");
		if (existsSync(dep)) rmSync(dep, { recursive: true, force: true });
		const r = await run(join(prefix, "node_modules", ".bin", "wechat-gateway"), ["--help"], {
			env: { ...process.env, HOME: join(root, "home") },
			cwd: root,
		});
		assert.equal(r.code, 1, "缺依赖时必须退出 1");
		assert.match(r.stderr, /找不到实现包 wechat-gateway-cli/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("阴性控制：注入坏值（skill 多一行）⇒ 逐字对拍必须抛错（证明 skill 门禁非空转）", () => {
	const a = readFileSync(join(repo, "skills", "wechat-gateway", "SKILL.md"), "utf8");
	const mutated = `${a}\n<!-- negative-control -->\n`;
	assert.throws(() => assertSkillEqual(a, mutated), /不一致/);
});
