/**
 * peer-conversation-transform.test.ts —— 对等往来消息插进主会话时间轴。
 *
 * 守四件事，每一件错了都是静默的（气泡照常画出来，只是位置不对或重复）：
 *   1. **按时间插**，不是追加到末尾；
 *   2. **平局时本地消息在前**（同一毫秒里发生的事，读者不会觉得自己错乱）；
 *   3. **早于窗口的消息不插**（否则分页边界抖动）；
 *   4. **没东西可插时返回原引用**（下游据此跳过重算）。
 */

import { describe, expect, test } from "bun:test";
import type { AdapterRenderUnit } from "@shared/pretext-layout/segment-adapter";
import {
	applyPeerConversation,
	isPeerElementKey,
	peerElementKey,
} from "./peer-conversation-transform";
import type { PeerConversationMessage } from "../peer-conversation-mode";

/** 造一个带时间的消息段（渲染单元）。 */
function msgUnit(id: string, createdAt: string): AdapterRenderUnit {
	return {
		kind: "segment",
		seg: {
			kind: "message",
			msg: { id, createdAt } as never,
		},
	} as unknown as AdapterRenderUnit;
}

/** 造一条往来消息。 */
function peerMessage(
	id: string,
	at: string,
	fromFirst = false,
): PeerConversationMessage {
	return {
		id,
		fromNarratorId: fromFirst ? "me" : "peer",
		toNarratorId: fromFirst ? "peer" : "me",
		fromName: fromFirst ? "我" : "对端",
		at,
		preview: `消息 ${id}`,
		fromFirst,
	};
}

const mode = (messages: PeerConversationMessage[]) => ({ messages, peerName: "对端" });

/** 取出结果里每个单元的标识，便于断言顺序。 */
function shapeOf(units: readonly AdapterRenderUnit[]): string[] {
	return units.map((unit) => {
		if (unit.kind === "element") {
			const key = unit.spec.key;
			return isPeerElementKey(key) ? key.slice("peermsg-".length) : key;
		}
		if (unit.kind === "segment" && unit.seg.kind === "message") {
			return (unit.seg.msg as { id?: string }).id ?? "?";
		}
		return "?";
	});
}

describe("applyPeerConversation", () => {
	test("按时间插入，不是追加到末尾", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z"), msgUnit("c", "2024-01-01T12:00:00Z")];
		const out = applyPeerConversation(units, mode([peerMessage("b", "2024-01-01T11:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["a", "b", "c"]);
		expect(out.inserted).toBe(1);
	});

	test("平局时本地消息在前（读者不会觉得自己错乱）", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z"), msgUnit("b", "2024-01-01T11:00:00Z")];
		const out = applyPeerConversation(units, mode([peerMessage("p", "2024-01-01T10:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["a", "p", "b"]);
	});

	test("早于窗口首条的消息不插（分页边界不抖动）", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z"), msgUnit("b", "2024-01-01T11:00:00Z")];
		const out = applyPeerConversation(units, mode([peerMessage("old", "2024-01-01T09:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["a", "b"]);
		expect(out.inserted).toBe(0);
	});

	test("没有往来消息时返回原引用（下游可跳过重算）", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z")];
		const out = applyPeerConversation(units, mode([]));
		expect(out.units).toBe(units as unknown as typeof out.units);
		expect(out.inserted).toBe(0);
	});

	test("全部消息都早于窗口时同样返回原引用", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z")];
		const out = applyPeerConversation(
			units,
			mode([peerMessage("old", "2024-01-01T01:00:00Z")]),
		);
		expect(out.units).toBe(units as unknown as typeof out.units);
	});

	test("比所有单元都晚的消息追加到末尾", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z")];
		const out = applyPeerConversation(units, mode([peerMessage("late", "2024-01-01T23:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["a", "late"]);
	});

	test("多条消息保持升序，即使输入乱序", () => {
		const units = [msgUnit("a", "2024-01-01T10:00:00Z"), msgUnit("z", "2024-01-01T20:00:00Z")];
		const out = applyPeerConversation(
			units,
			mode([
				peerMessage("m3", "2024-01-01T15:00:00Z"),
				peerMessage("m1", "2024-01-01T11:00:00Z"),
				peerMessage("m2", "2024-01-01T13:00:00Z"),
			]),
		);
		expect(shapeOf(out.units)).toEqual(["a", "m1", "m2", "m3", "z"]);
		expect(out.inserted).toBe(3);
	});

	test("⚠️ 尾部无时间的单元按 +∞ 处理：新消息排在它们之前", () => {
		// 尾部无时间的单元是还在流式增长的行（合成卡片 / 流式正文）。把它们
		// 当成「最早」会让新消息永远排在它们后面，读者看到的是旧消息压在
		// 正在输出的内容下面。
		const streaming = { kind: "element", spec: { kind: "round-group", key: "live" } };
		const units = [
			msgUnit("a", "2024-01-01T10:00:00Z"),
			streaming as unknown as AdapterRenderUnit,
		];
		const out = applyPeerConversation(units, mode([peerMessage("p", "2024-01-01T15:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["a", "p", "live"]);
	});

	test("中间无时间的单元继承前一个单元的时间", () => {
		const noTime = { kind: "element", spec: { kind: "round-group", key: "mid" } };
		const units = [
			msgUnit("a", "2024-01-01T10:00:00Z"),
			noTime as unknown as AdapterRenderUnit,
			msgUnit("b", "2024-01-01T20:00:00Z"),
		];
		const out = applyPeerConversation(units, mode([peerMessage("p", "2024-01-01T12:00:00Z")]));
		// `p` 晚于 a(10:00) 但早于 b(20:00)：mid 继承 10:00，所以 p 在 mid 之后。
		expect(shapeOf(out.units)).toEqual(["a", "mid", "p", "b"]);
	});

	test("合成元素的 key 可识别且稳定（跨重建不变）", () => {
		expect(peerElementKey("abc")).toBe("peermsg-abc");
		expect(isPeerElementKey("peermsg-abc")).toBe(true);
		expect(isPeerElementKey("roundgroup-x")).toBe(false);
	});

	test("空单元序列 + 有消息：全部按序输出，不抛错", () => {
		const out = applyPeerConversation([], mode([peerMessage("p", "2024-01-01T10:00:00Z")]));
		expect(shapeOf(out.units)).toEqual(["p"]);
	});
});
