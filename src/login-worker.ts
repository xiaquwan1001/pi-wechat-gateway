/** 子进程：跑官方扫码流程，结果写 login.json + credentials.json（见 login.ts 的注释）。 */
import fs from "node:fs";
import path from "node:path";

const stateDir = process.env.PI_WECHAT_STATE?.trim() || path.join(process.env.HOME ?? "", ".pi", "wechat");
const jsonFile = path.join(stateDir, "login.json");
const credFile = path.join(stateDir, "credentials.json");

const write = (value: Record<string, unknown>): void => {
	fs.mkdirSync(stateDir, { recursive: true });
	fs.writeFileSync(jsonFile, `${JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2)}\n`);
};

const say = (msg: string): void => {
	process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
};

async function main(): Promise<void> {
	const { startWeixinLoginWithQr, waitForWeixinLogin } = await import("@tencent-weixin/openclaw-weixin/dist/src/auth/login-qr.js");
	const started = await startWeixinLoginWithQr({ accountId: "pi-gateway" });
	if (!started.qrcodeUrl) {
		write({ stage: "start-failed", message: started.message ?? "没有拿到二维码" });
		say(`start failed: ${started.message}`);
		return;
	}
	write({ stage: "qr", url: started.qrcodeUrl, sessionKey: started.sessionKey, message: started.message ?? "" });
	say(`QR: ${started.qrcodeUrl}`);

	const result = await waitForWeixinLogin({ sessionKey: started.sessionKey, timeoutMs: 480_000 });
	if (!result.connected || !result.botToken) {
		write({ stage: result.alreadyConnected ? "already-connected" : "failed", message: result.message ?? "" });
		say(`login failed: ${result.message}`);
		return;
	}
	fs.writeFileSync(credFile, `${JSON.stringify({ token: result.botToken, userId: result.userId, baseUrl: result.baseUrl, accountId: result.accountId, savedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
	// 新账号 = 新游标：旧 buf/context 一律作废，避免把旧账号的消息带进来。
	// `credentials.cleared` 是「凭据被主动清除」的墓碑（阻止退回旧插件凭据），重配成功即失效。
	for (const f of ["sync.json", "context-tokens.json", "pending-reply.json", "credentials.cleared"]) {
		try {
			fs.rmSync(path.join(stateDir, f), { force: true });
		} catch {
			/* ignore */
		}
	}
	fs.writeFileSync(path.join(stateDir, "fresh-login.json"), `${JSON.stringify({ at: new Date().toISOString(), accountId: result.accountId }, null, 2)}\n`);
	write({ stage: "connected", accountId: result.accountId, userId: result.userId, message: result.message ?? "" });
	say(`connected accountId=${result.accountId}`);
}

main().catch((error) => {
	write({ stage: "error", message: String(error) });
	say(`error: ${String(error)}`);
	process.exit(1);
});
