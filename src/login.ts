/**
 * iLink 扫码配对（现场配对用）。官方 `auth/login-qr.js` 在需要「手机显示的数字」时会读 stdin，
 * 所以整个流程跑在**独立子进程**里，stdin 接一个 FIFO；我们只通过文件交换：
 *   login.json  {stage, url, sessionKey, connected, message, at}
 *   login.log   子进程原始输出（人看）
 *   login.fifo  验证码入口（`login-code <数字>` 往里写一行）
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function loginPaths(stateDir: string) {
	return {
		json: path.join(stateDir, "login.json"),
		log: path.join(stateDir, "login.log"),
		fifo: path.join(stateDir, "login.fifo"),
		credentials: path.join(stateDir, "credentials.json"),
		worker: new URL("./login-worker.ts", import.meta.url).pathname,
	};
}

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	fs.renameSync(tmp, file);
}

export function readLogin(stateDir: string): Record<string, unknown> | null {
	try {
		return JSON.parse(fs.readFileSync(loginPaths(stateDir).json, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** 启动一次后台配对：立刻返回（二维码 URL 在 login.json 里，约 1-3 秒出现）。 */
export function startLogin(stateDir: string): { pid: number | undefined; fifo: string } {
	const p = loginPaths(stateDir);
	fs.mkdirSync(stateDir, { recursive: true });
	if (!fs.existsSync(p.fifo)) {
		spawnSync("mkfifo", [p.fifo]);
	}
	if (!fs.existsSync(p.fifo)) throw new Error(`无法创建 FIFO：${p.fifo}（需要 mkfifo）`);
	fs.writeFileSync(p.log, "");
	// FIFO 以 O_RDWR|O_NONBLOCK 打开：读写打开都不会阻塞（O_RDONLY 会一直等 writer）
	const fifoFd = fs.openSync(p.fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
	const child = spawn(process.execPath, [p.worker], {
		detached: true,
		stdio: [fifoFd, fs.openSync(p.log, "a"), fs.openSync(p.log, "a")],
		env: { ...process.env, PI_WECHAT_STATE: stateDir },
	});
	child.unref();
	return { pid: child.pid, fifo: p.fifo };
}

export function sendVerifyCode(stateDir: string, code: string): void {
	fs.appendFileSync(loginPaths(stateDir).fifo, `${String(code).trim()}\n`);
}
