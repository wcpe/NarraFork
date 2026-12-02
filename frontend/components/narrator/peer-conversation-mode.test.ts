/**
 * peer-conversation-mode.test.ts —— 时间窗口裁剪。
 *
 * 裁剪存在的理由：主会话按 `beforeSeq` 分页，往来消息按时间。不裁的话，读者
 * 翻到很早的历史时会突然看到一堆时间上属于「未来」的往来。
 */

import { describe, expect, test } from "bun:test";
import { intersectPeerMessages } from "./peer-conversation-mode";
import type { PeerConversationMessage } from "./peer-conversation-mode";

function message(id: string, at: string): PeerConversationMessage {
	return {
		id,
		fromNarratorId: "a",
		toNarratorId: "b",
		fromName: "A",
		at,
		preview: id,
		fromFirst: false,
	};
}

const at = (iso: string) => Date.parse(iso);

describe("intersectPeerMessages", () => {
	test("两端都不给 → 不裁（返回全部）", () => {
		const all = [message("a", "2024-01-01T10:00:00Z"), message("b", "2024-01-02T10:00:00Z")];
		expect(intersectPeerMessages(all, undefined, undefined)).toHaveLength(2);
	});

	test("按下界裁掉更早的", () => {
		const all = [message("early", "2024-01-01T01:00:00Z"), message("late", "2024-01-01T12:00:00Z")];
		const out = intersectPeerMessages(all, at("2024-01-01T06:00:00Z"), undefined);
		expect(out.map((m) => m.id)).toEqual(["late"]);
	});

	test("按上界裁掉更晚的", () => {
		const all = [message("early", "2024-01-01T01:00:00Z"), message("late", "2024-01-01T12:00:00Z")];
		const out = intersectPeerMessages(all, undefined, at("2024-01-01T06:00:00Z"));
		expect(out.map((m) => m.id)).toEqual(["early"]);
	});

	test("两端都裁", () => {
		const all = [
			message("before", "2024-01-01T01:00:00Z"),
			message("inside", "2024-01-01T06:00:00Z"),
			message("after", "2024-01-01T23:00:00Z"),
		];
		const out = intersectPeerMessages(
			all,
			at("2024-01-01T05:00:00Z"),
			at("2024-01-01T07:00:00Z"),
		);
		expect(out.map((m) => m.id)).toEqual(["inside"]);
	});

	test("边界值保留（inclusive）", () => {
		const all = [message("edge", "2024-01-01T06:00:00Z")];
		const out = intersectPeerMessages(
			all,
			at("2024-01-01T06:00:00Z"),
			at("2024-01-01T06:00:00Z"),
		);
		expect(out).toHaveLength(1);
	});

	test("⚠️ 时间解析失败的条目保留：宁可多显示一条，也不要静默吞掉往来记录", () => {
		const all = [message("broken", "不是时间"), message("ok", "2024-01-01T12:00:00Z")];
		const out = intersectPeerMessages(all, at("2024-01-01T06:00:00Z"), undefined);
		expect(out.map((m) => m.id)).toEqual(["broken", "ok"]);
	});

	test("不修改传入数组（返回新数组）", () => {
		const all = [message("a", "2024-01-01T10:00:00Z")];
		const out = intersectPeerMessages(all, undefined, undefined);
		expect(out).not.toBe(all);
		expect(all).toHaveLength(1);
	});
});
