/**
 * round-group-compose.test.ts — 运行期合成。
 *
 * 折叠的单位是 **chunk**（一段连续过程元素），不是「用户回合」。失败方式全是
 * 静默的（不报错，只是列表少了一段 / 多了一个空档 / 折叠条指向错的块），所以
 * 逐条钉住：
 *   1. 只有连续过程元素串被折，用户气泡与正文**留在外面**；
 *   2. 被折叠元素原样搬进子列表（键不变），不是重建；
 *   3. 没有任何块可折时返回原数组引用（下游据此跳过重算）；
 *   4. 折叠条的 key 以**块首**派生，同一用户回合切出的多块各有各的 key；
 *   5. 默认态恒为收起 —— 收起态高度是常量，块结算时几何不变。
 */

import { describe, expect, it } from "bun:test";
import type { MeasuredElement } from "@shared/pretext-layout/prepared-block";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import { roundGroupHeaderHeight } from "./measure/measure-round-group";
import {
	type ComposableItem,
	composeRoundGroups,
	formatRoundFoldTitle,
	formatTokenCount,
	roundGroupKey,
} from "./round-group-compose";

function measured(height: number): MeasuredElement {
	return {
		height,
		blocks: [],
		frame: { blocks: [], contentHeight: height, usedWidth: 400 },
		contentWidth: 400,
		usedWidth: 400,
	};
}

function item(spec: ElementSpec, height = 20): ComposableItem {
	return { spec, measured: measured(height) };
}

function userBubble(key: string, origin: unknown = "user"): ElementSpec {
	return { kind: "message-bubble", key, data: { role: "user", origin, text: "q" } } as ElementSpec;
}

function assistantText(key: string): ElementSpec {
	return { kind: "markdown", key, data: { text: "a" } } as ElementSpec;
}

function toolCall(key: string): ElementSpec {
	return { kind: "tool-call", key, data: {} } as ElementSpec;
}

const baseOptions = {
	enabled: true,
	buildTitle: ({ durationMs }: { durationMs: number | undefined }) =>
		durationMs ? `已处理 ${Math.round(durationMs / 1000)}s` : "已处理",
};

describe("composeRoundGroups", () => {
	it("只折连续过程元素串，用户气泡与正文都留在外面", () => {
		const items = [
			item(userBubble("u1")), // 0 用户气泡
			item(toolCall("t1")), // 1 ┐ 折叠
			item(toolCall("t2")), // 2 ┘
			item(assistantText("a1")), // 3 正文
		];
		const out = composeRoundGroups(items, baseOptions);
		expect(out.map((i) => i.spec.kind)).toEqual(["message-bubble", "round-group", "markdown"]);
		expect(out[0]!.spec.key).toBe("u1");
		expect(out[2]!.spec.key).toBe("a1");
	});

	it("被折叠子元素原样搬进 data（键不变，不是重建）", () => {
		const items = [
			item(userBubble("u1")),
			item(toolCall("t1")),
			item(toolCall("t2")),
			item(assistantText("a1")),
		];
		const out = composeRoundGroups(items, baseOptions);
		const data = out[1]!.spec.data as { childCount: number; roundKey: string };
		expect(data.childCount).toBe(2);
		// roundKey 指向块首（首个过程元素），供展开态按块托管。
		expect(data.roundKey).toBe("t1");
	});

	it("折叠条高度 = 头部常量（收起态，不预测展开体）", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, baseOptions);
		expect(out[1]!.measured.height).toBe(roundGroupHeaderHeight());
	});

	it("没有可折的块 → 返回原数组引用", () => {
		const items = [item(userBubble("u")), item(assistantText("a"))];
		expect(composeRoundGroups(items, baseOptions)).toBe(items as unknown as typeof items);
	});

	it("运行中的块折成 live 限高窗口", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(toolCall("t2"))];
		const out = composeRoundGroups(items, {
			...baseOptions,
			isLiveSpec: (spec) => spec.key === "t2",
		});
		expect(out.map((i) => i.spec.kind)).toEqual(["message-bubble", "round-group"]);
		const data = out[1]!.spec.data as { mode?: string; childCount: number };
		expect(data.mode).toBe("live");
		// live 折的是整串过程元素 —— 没有「最终回复」可留在外面。
		expect(data.childCount).toBe(2);
	});

	it("任何块都默认收起 —— live 与 done 共用同一条默认态", () => {
		// 这条是本次重构的核心：收起态高度是常量、与 mode 无关，所以块在
		// live↔done 之间结算时几何不变，虚拟列表不会因为形态切换而重排。
		const liveItems = [item(userBubble("u")), item(toolCall("t")), item(toolCall("t2"))];
		const liveOut = composeRoundGroups(liveItems, {
			...baseOptions,
			isLiveSpec: (spec) => spec.key === "t2",
		});
		expect((liveOut[1]!.spec.opts as { open?: boolean } | undefined)?.open).toBe(false);

		const doneItems = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const doneOut = composeRoundGroups(doneItems, baseOptions);
		expect((doneOut[1]!.spec.opts as { open?: boolean } | undefined)?.open).toBe(false);
	});

	it("显式预览才打开，且不再有反向的 closedRoundKeys", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(toolCall("t2"))];
		const preview = composeRoundGroups(items, {
			...baseOptions,
			previewRoundKeys: new Set(["t"]),
		});
		expect((preview[1]!.spec.opts as { open?: boolean } | undefined)?.open).toBe(true);
	});

	it("没有 lod 入参：档位不再参与折叠决定", () => {
		// 结构保证：`ComposeRoundGroupsOptions` 里没有 lod，所以「任意档位都能折」
		// 不是靠某处判断实现的，而是这个函数压根看不到档位。
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, baseOptions);
		expect("lod" in baseOptions).toBe(false);
		expect(out).not.toBe(items as unknown as typeof out);
	});

	it("设置关掉折叠 → 不折", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, { ...baseOptions, enabled: false });
		expect(out).toBe(items as unknown as typeof out);
	});

	it("读者手动提升过的块不折（避免重复合成）", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, {
			...baseOptions,
			expandedRoundKeys: new Set(["t"]),
		});
		expect(out).toBe(items as unknown as typeof out);
	});

	it("多个块各自折叠，互不影响", () => {
		const items = [
			item(userBubble("u1")),
			item(toolCall("a")),
			item(assistantText("r1")),
			item(userBubble("u2")),
			item(toolCall("b")),
			item(assistantText("r2")),
		];
		const out = composeRoundGroups(items, baseOptions);
		expect(out.map((i) => i.spec.kind)).toEqual([
			"message-bubble",
			"round-group",
			"markdown",
			"message-bubble",
			"round-group",
			"markdown",
		]);
	});

	it("⭐ 工具之间的过程文字把串切成两块 —— 这是「反复进出窗口」的根因", () => {
		// 旧实现把 t1/mid/t2 当成「一轮的过程」，mid 成了「最终回复」→ 窗口塌陷；
		// 按 chunk 分段，mid 只是断开处，两块各自成块。
		const items = [
			item(userBubble("u1")),
			item(toolCall("t1")),
			item(assistantText("mid")),
			item(toolCall("t2")),
		];
		const out = composeRoundGroups(items, baseOptions);
		expect(out.map((i) => i.spec.kind)).toEqual([
			"message-bubble",
			"round-group", // t1
			"markdown", // mid 留在外面
			"round-group", // t2
		]);
	});

	it("⚠️ 系统代发的 role=user 不是过程元素，会断开过程串", () => {
		const items = [
			item(userBubble("u1", "user")),
			item(toolCall("t1")),
			item(userBubble("sys", "system")), // 自动续跑
			item(toolCall("t2")),
			item(assistantText("r1")),
		];
		const out = composeRoundGroups(items, baseOptions);
		// 系统卡不在过程集合里，于是过程串被它断开成两段。
		expect(out.map((i) => i.spec.kind)).toEqual([
			"message-bubble",
			"round-group",
			"message-bubble",
			"round-group",
			"markdown",
		]);
	});

	it("时长从块首算到块内最后一个带时间戳的元素", () => {
		const items = [item(userBubble("u")), item(toolCall("t1")), item(toolCall("t2"))];
		const times = new Map([
			["t1", 1000],
			["t2", 135_000], // 134s
		]);
		const out = composeRoundGroups(items, {
			...baseOptions,
			readTime: (spec) => times.get(spec.key),
			buildTitle: ({ durationMs }) => `已处理 ${Math.round((durationMs ?? 0) / 1000)}s`,
		});
		expect((out[1]!.spec.data as { title: string }).title).toBe("已处理 134s");
	});

	it("时间缺失 → 标题仍成立（不含时长段）", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, {
			...baseOptions,
			readTime: () => undefined,
			buildTitle: ({ durationMs }) => (durationMs ? "有时长" : "无时长"),
		});
		expect((out[1]!.spec.data as { title: string }).title).toBe("无时长");
	});

	it("⭐ 正文无时间戳（markdown 只有文本）不影响块的时长", () => {
		// 真实形状：正文是 markdown，data 就是纯字符串 block.text，不带 createdAt。
		// 块的时间两端都取自块内过程元素，所以正文缺时间戳完全无影响。
		const items = [
			item(userBubble("u")),
			item(toolCall("t1")),
			item(toolCall("t2")), // 最后一个带时间的元素
			item(assistantText("a")), // 没有时间戳，且不在块内
		];
		const times = new Map<string, number>([
			["t1", 30_000],
			["t2", 90_000],
			// "a" 故意不在表里
		]);
		const out = composeRoundGroups(items, {
			...baseOptions,
			readTime: (spec) => times.get(spec.key),
			buildTitle: ({ durationMs }) =>
				durationMs ? `已处理 ${Math.round(durationMs / 1000)}s` : "无时长",
		});
		// 90s - 30s = 60s（块首 t1，块尾 t2）
		expect((out[1]!.spec.data as { title: string }).title).toBe("已处理 60s");
	});

	it("块首无时间 → 无时长（不猜）", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, {
			...baseOptions,
			readTime: (spec) => (spec.key === "t" ? undefined : 5000),
			buildTitle: ({ durationMs }) => (durationMs ? "有时长" : "无时长"),
		});
		expect((out[1]!.spec.data as { title: string }).title).toBe("无时长");
	});

	it("被折叠首元素带 unitStart → 折叠条继承（不留空档）", () => {
		const items = [
			item(userBubble("u")),
			item({ ...toolCall("t"), unitStart: true }),
			item(assistantText("a")),
		];
		const out = composeRoundGroups(items, baseOptions);
		expect(out[1]!.spec.unitStart).toBe(true);
	});

	it("首元素不带 unitStart → 折叠条也不带", () => {
		const items = [item(userBubble("u")), item(toolCall("t")), item(assistantText("a"))];
		const out = composeRoundGroups(items, baseOptions);
		expect(out[1]!.spec.unitStart).toBeUndefined();
	});
});

describe("formatRoundFoldTitle", () => {
	it("时长 + token 两段", () => {
		expect(formatRoundFoldTitle("已处理", 134_000, 12_345)).toBe("已处理 2m 14s · 12.3k token");
	});

	it("只有时长（token 查不到 → 不写 token 段）", () => {
		expect(formatRoundFoldTitle("已处理", 45_000, undefined)).toBe("已处理 45s");
	});

	it("只有 token（时长查不到 → 不写时长段）", () => {
		// provider 回报了 usage 但老数据没有时间戳，这是真实会出现的组合。
		expect(formatRoundFoldTitle("已处理", undefined, 3400)).toBe("已处理 3.4k token");
	});

	it("两段都缺 → 光秃秃的「已处理」，绝不编数字", () => {
		expect(formatRoundFoldTitle("已处理", undefined, undefined)).toBe("已处理");
		expect(formatRoundFoldTitle("已处理", 0, 0)).toBe("已处理");
	});

	it("不到 1 秒 → <1s", () => {
		expect(formatRoundFoldTitle("已处理", 400, undefined)).toBe("已处理 <1s");
	});
});

describe("formatTokenCount", () => {
	it("千 / 百万", () => {
		expect(formatTokenCount(980)).toBe("980");
		expect(formatTokenCount(1200)).toBe("1.2k");
		expect(formatTokenCount(12_345)).toBe("12.3k");
		expect(formatTokenCount(340_000)).toBe("340k");
		expect(formatTokenCount(1_500_000)).toBe("1.5M");
	});

	it("非正数 / NaN → 空串（不显示 0）", () => {
		expect(formatTokenCount(0)).toBe("");
		expect(formatTokenCount(-5)).toBe("");
		expect(formatTokenCount(Number.NaN)).toBe("");
		expect(formatTokenCount(undefined)).toBe("");
	});
});

describe("roundGroupKey", () => {
	it("以块首元素的 key 派生（重排后稳定）", () => {
		const specs = [userBubble("u1"), toolCall("t"), assistantText("a")];
		expect(roundGroupKey({ from: 1, to: 2, live: false }, specs)).toBe("roundgroup-t");
	});

	it("不同的块拿到不同的 key（同一用户回合切出的多块不会串）", () => {
		const specs = [toolCall("t1"), assistantText("mid"), toolCall("t2")];
		expect(roundGroupKey({ from: 0, to: 1, live: false }, specs)).toBe("roundgroup-t1");
		expect(roundGroupKey({ from: 2, to: 3, live: true }, specs)).toBe("roundgroup-t2");
	});
});
