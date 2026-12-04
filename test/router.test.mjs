import assert from "node:assert/strict";
import test from "node:test";

import {
	formatOutbound,
	inQuietHours,
	mergeDigest,
	priorityOf,
	routeInbound,
	shouldSend,
	slugFromQuote,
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

test("slugFor 与 pi-nightly 同口径（跨包契约）", async () => {
	const home = (await import("node:os")).homedir();
	assert.equal(slugFor(home), "home");
	assert.equal(slugFor("/tmp/lobcorp-remake-rs"), "lobcorp-remake-rs");
	// 存在 pi-nightly 时逐字对拍，防止两边各改一半
	try {
		const mod = await import(process.env.PI_NIGHTLY_PLUGIN ? `${process.env.PI_NIGHTLY_PLUGIN}/extensions/pi-nightly.ts` : "/home/xuqianhui/pi-plugins/pi-nightly/extensions/pi-nightly.ts");
		for (const p of ["/tmp/a", "/tmp/lobcorp-remake-rs", home, "/tmp/中文 目录"]) {
			assert.equal(slugFor(p), mod.slugFor(p), `slug 口径漂移：${p}`);
		}
	} catch {
		// 没有 night 插件时跳过（不是失败）
	}
});

test("旧插件状态平移：游标与 context token", async () => {
	const { importCursor, importContextTokens } = await import("../src/migrate.ts");
	assert.equal(importCursor({ cursor: "abc" }), "abc");
	assert.equal(importCursor(null), "");
	assert.deepEqual(importContextTokens({ tokens: { u1: "t1", u2: "  " } }), { u1: "t1" });
	assert.deepEqual(importContextTokens(null), {});
});
