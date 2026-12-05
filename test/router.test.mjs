import assert from "node:assert/strict";
import test from "node:test";

import {
	ageText,
	formatInbound,
	formatOutbound,
	inQuietHours,
	mergeDigest,
	priorityOf,
	routeInbound,
	shouldSend,
	slugFromQuote,
	trustedSentAt,
} from "../src/router.ts";
import { slugFor } from "../src/slug.ts";

test("出站统一带 [slug] 前缀，引用路由才有依据", () => {
	assert.equal(formatOutbound("lobcorp", "构建好了"), "[lobcorp] 构建好了");
});

test("slugFromQuote：取最后一个合法 [slug]", () => {
	assert.equal(slugFromQuote("[a] 正文"), "a");
	assert.equal(slugFromQuote("[a] x [b] y"), "b");
	assert.equal(slugFromQuote("没有标签"), null);
	assert.equal(slugFromQuote("[] 空"), null);
	assert.equal(slugFromQuote(null), null);
});

test("routeInbound：前缀 > 引用 > 最近提问 > hub", () => {
	assert.deepEqual(routeInbound({ text: "@proj 做点事" }, { pendingSlug: "other" }), { slug: "proj", reason: "prefix", body: "做点事" });
	assert.equal(routeInbound({ text: "好的", quotedText: "[proj] 需要你确认" }).slug, "proj");
	assert.equal(routeInbound({ text: "好的", quotedText: "[proj] x", from: "u" }).reason, "quote");
	assert.equal(routeInbound({ text: "好的" }, { pendingSlug: "boot-a" }).reason, "pending");
	assert.equal(routeInbound({ text: "随便聊聊" }, { hubSlug: "hub" }).slug, "hub");
	// 引用优先于「最近提问」：用户引用谁就是在回答谁
	assert.equal(routeInbound({ text: "1", quotedText: "[a] q" }, { pendingSlug: "b" }).slug, "a");
});

test("inQuietHours：支持跨零点窗口", () => {
	const q = { from: 23 * 60 + 40, to: 7 * 60 + 30 };
	assert.equal(inQuietHours(23 * 60 + 50, q.from, q.to), true);
	assert.equal(inQuietHours(3 * 60, q.from, q.to), true);
	assert.equal(inQuietHours(8 * 60, q.from, q.to), false);
	assert.equal(inQuietHours(12 * 60, q.from, q.to), false);
	assert.equal(inQuietHours(60, 60, 60), false, "from==to 表示不启用");
});

test("shouldSend：免打扰里只放 urgent", () => {
	const q = { from: 23 * 60 + 40, to: 7 * 60 + 30 };
	assert.equal(shouldSend("digest", 23 * 60 + 50, q), false);
	assert.equal(shouldSend("now", 2 * 60, q), false);
	assert.equal(shouldSend("urgent", 2 * 60, q), true);
	assert.equal(shouldSend("digest", 12 * 60, q), true);
});

test("mergeDigest / priorityOf", () => {
	assert.equal(mergeDigest(["a", " ", "b"]), "a\n---\nb");
	assert.equal(priorityOf("urgent"), "urgent");
	assert.equal(priorityOf("bogus"), "digest");
	assert.equal(priorityOf(undefined), "digest");
});

test("slugFor 与 pi-auto 同一份算法（跨包契约，逐字对拍）", async (t) => {
	const home = (await import("node:os")).homedir();
	const vectors = [home, "/tmp/lobcorp-remake-rs", "/tmp/a/b", "/tmp/中文 目录", "/tmp/a.b@c"];
	// 固定向量：算法本身的期望值（GW 侧单独断言，别只想靠对拍）
	assert.equal(slugFor(home), "home");
	assert.equal(slugFor("/tmp/lobcorp-remake-rs"), "tmp-lobcorp-remake-rs");
	assert.equal(slugFor("/tmp/a/b"), "tmp-a-b", "多层目录不能只取 basename");
	assert.equal(slugFor("/tmp/a.b@c"), "tmp-a-b-c");

	// 对拍对象：**写 still 在用的实现**（pi-auto 用 slug 命名 tmux 会话与 retired/<slug>.json）；
	// 2026-12-05 前这里指 boot-agents/extensions/nightly.ts（已退役），import 失败被 catch 吞掉 ⇒ 永远绿但不比对。
	const candidates = [process.env.PI_AUTO_PLUGIN, (await import("node:path")).join(home, "pi-plugins", "pi-auto")].filter(Boolean);
	let reference;
	for (const base of candidates) {
		try {
			const mod = await import(`${base}/extensions/pi-auto.ts`);
			if (typeof mod.slugFor === "function") {
				reference = mod.slugFor;
				break;
			}
		} catch {
			/* 下一个候选 */
		}
	}
	if (!reference) {
		t.skip("pi-auto 不在本机（或不可 import）：跨包对拍跳过 —— 这不是通过，只是无法比对");
		return;
	}
	for (const p of vectors) assert.equal(slugFor(p), reference(p), `slug 口径漂移：${p}`);
});

test("旧插件状态平移：游标与 context token", async () => {
	const { importCursor, importContextTokens } = await import("../src/migrate.ts");
	assert.equal(importCursor({ cursor: "abc" }), "abc");
	assert.equal(importCursor(null), "");
	assert.deepEqual(importContextTokens({ tokens: { u1: "t1", u2: "  " } }), { u1: "t1" });
	assert.deepEqual(importContextTokens(null), {});
});

test("formatInbound：新鲜消息只带【微信】；积压消息自报年龄与发送时刻", () => {
	const now = new Date("2026-12-04T12:00:00+08:00");
	assert.equal(formatInbound("跑一下测试", { now, sentAt: new Date("2026-12-04T11:55:00+08:00") }), "【微信】跑一下测试");
	assert.equal(formatInbound("跑一下测试", { now, sentAt: null }), "【微信】跑一下测试");
	assert.equal(
		formatInbound("跑一下测试", { now, sentAt: new Date("2026-12-04T09:00:00+08:00") }),
		"【微信·积压 3 小时（12-04 09:00 发出）→ 先确认是否仍要执行】跑一下测试",
	);
	// 阈值可调；临界值按 >= 判定（宁可多标一次）
	assert.equal(formatInbound("x", { now, sentAt: new Date("2026-12-04T11:50:00+08:00"), staleAfterMs: 10 * 60_000 }).startsWith("【微信·积压"), true);
	assert.equal(formatInbound("x", { now, sentAt: new Date("2026-12-04T11:50:01+08:00"), staleAfterMs: 10 * 60_000 }), "【微信】x");
});

test("ageText：分钟/小时/天的量级", () => {
	assert.equal(ageText(30_000), "1 分钟");
	assert.equal(ageText(59 * 60_000), "59 分钟");
	assert.equal(ageText(60 * 60_000), "1 小时");
	assert.equal(ageText(23 * 3600_000), "23 小时");
	assert.equal(ageText(48 * 3600_000), "2 天");
});

test("trustedSentAt：秒/毫秒都认，明显离谱的（未来/太旧/0）判为不可信", () => {
	const now = new Date("2026-12-04T12:00:00+08:00");
	const nowMs = now.getTime();
	assert.equal(trustedSentAt(nowMs - 60_000, now), nowMs - 60_000);
	const asSec = Math.floor((nowMs - 60_000) / 1000);
	assert.ok(Math.abs((trustedSentAt(asSec, now) ?? 0) - (nowMs - 60_000)) < 1000, "秒级时间戳按 ×1000 换算（误差 <1s）");
	assert.equal(trustedSentAt(undefined, now), null);
	assert.equal(trustedSentAt(0, now), null);
	assert.equal(trustedSentAt(nowMs + 10 * 60_000, now), null, "未来 10 分钟不可信");
	assert.equal(trustedSentAt(nowMs - 30 * 24 * 3600_000, now), null, "30 天前不可信（可能是脏数据）");
});
