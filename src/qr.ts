/**
 * 终端二维码：`login` 要把配对链接画成能直接扫的二维码（纯文本块字符，不依赖图片查看器）。
 * qrcode-terminal 是官方包的依赖，这里显式声明；取不到就只打印链接，不阻断配对。
 */
type QrGenerator = { generate: (text: string, opts: { small: boolean }, cb: (out: string) => void) => void };

export async function renderQr(text: string, small = true): Promise<string | null> {
	try {
		const mod = (await import("qrcode-terminal")) as unknown as { default?: QrGenerator } & Partial<QrGenerator>;
		const qr = mod.default ?? (mod as QrGenerator);
		if (typeof qr?.generate !== "function") return null;
		return await new Promise<string>((resolve) => {
			let done = false;
			const finish = (out: string) => {
				if (done) return;
				done = true;
				resolve(out);
			};
			qr.generate(text, { small }, finish);
			const timer = setTimeout(() => finish(""), 2000);
			timer.unref?.();
		});
	} catch {
		return null;
	}
}
