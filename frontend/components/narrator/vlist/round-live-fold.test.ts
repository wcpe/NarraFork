/**
 * round-live-fold.test.ts —— 进行中轮次的「限高窗口」折叠计划。
 *
 * 这一组测试守的是本功能的核心语义，也是上一批改动漏掉的那一半：
 *
 *   - 已完成的轮折的是「过程」，最终回复留在外面（planRoundFold）；
 *   - **正在跑的轮**没有最终回复可留，要把全部过程关进限高窗口
 *     （planLiveRoundFold）—— 否则长轮会把整屏推走。
 *
 * 两者共用同一个元素种类，但折叠区间与触发条件完全不同，所以分别断言，
 * 防止将来有人「顺手统一」把进行中的轮的尾部也留在外面。
 */

import { describe, expect, test } from "bun:test";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import {
	LIVE_FOLD_MIN_ELEMENTS,
	planLiveRoundFold,
	planRoundFold,
	splitRoundSegments,
} from "./round-group";

/** 造一个用户气泡（轮首）。 */
function userSpec(key: string): ElementSpec {
	return {
		kind: "message-bubble",
		key,
		data: { role: "user", origin: "user" },
	} as unknown as ElementSpec;
}

/** 造一个工具卡（过程元素）。`active` 决定它是否还在跑。 */
function toolSpec(key: string, active = false): ElementSpec {
	return {
		kind: "tool-call",
		key,
		data: { toolName: "Read", status: active ? "running" : "success" },
	} as unknown as ElementSpec;
}

/** 造一个最终回复。 */
function replySpec(key: string): ElementSpec {
	return { kind: "markdown", key, data: "结论" } as unknown as ElementSpec;
}

/**
 * 造一个**仍在流式**的正文。
 *
 * 必须与真实 adapter 同形（`kind: "markdown"` + `opts.streamingContent: true`）：
 * 这个测试守的就是「只看 kind 会把流式正文误当结论」，形状不对就守不住。
 * 见 `segment-adapter.ts` 的 liveMarkdown 分支。
 */
function streamingReplySpec(key: string): ElementSpec {
	return {
		kind: "markdown",
		key,
		data: "半句话……",
		opts: { streamingContent: true },
	} as unknown as ElementSpec;
}

const liveOf = (spec: ElementSpec): boolean => {
	// 与 shell 的真实 `isLiveSpec` 对齐：流式正文也是活跃证据。
	if (spec.opts?.streamingContent === true) return true;
	const data = spec.data as { status?: unknown; isStreaming?: unknown } | undefined;
	if (!data || typeof data !== "object") return false;
	return data.status === "running" || data.isStreaming === true;
};

describe("planLiveRoundFold", () => {
	test("进行中的轮折叠轮首之后的全部过程元素（含尾部）", () => {
		const specs = [
			userSpec("u1"),
			toolSpec("t1"),
			toolSpec("t2"),
			toolSpec("t3", true),
		];
		const [seg] = splitRoundSegments(specs);
		const fold = planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf });
		expect(fold).toEqual({ foldFrom: 1, foldTo: 4 });
	});

	test("⚠️ 尾部流式中元素也要折进去，否则窗口里看不到最新动作", () => {
		// 这正是 planRoundFold 与 planLiveRoundFold 的分歧点：前者以最终回复为界，
		// 后者必须延伸到序列末尾。
		const specs = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), toolSpec("t3", true)];
		const [seg] = splitRoundSegments(specs);
		const live = planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf });
		expect(live!.foldTo).toBe(specs.length);
	});

	test("已有最终回复的轮不是「进行中」，返回 null（交给 planRoundFold）", () => {
		const specs = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), replySpec("r1")];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf })).toBeNull();
		// 同一轮在 done 路径上确实会折 —— 证明这不是「什么都不折」。
		expect(planRoundFold(specs, seg!, { isLiveSpec: liveOf })).not.toBeNull();
	});

	/**
	 * ⚠️ 回归：流式正文与最终回复是**同一个 kind**（`markdown`），只差
	 * `opts.streamingContent`。曾经 `isFinalReplySpec` 只看 kind，于是正文一开始
	 * 流式就算「这一轮已有最终回复」—— live 窗口不再打开，长轮在流式期间整屏内联，
	 * 正是限高窗口要解决的场景被它自己挡掉了。
	 */
	test("⚠️ 流式中的正文不算最终回复：live 窗口仍要打开", () => {
		const specs = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), streamingReplySpec("r1")];
		const [seg] = splitRoundSegments(specs);
		// 切轮层就不该把它认成结论；不然后面两条计划都从错误的输入出发。
		expect(seg!.finalReplyIndex).toBe(-1);
		const live = planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf });
		expect(live).toEqual({ foldFrom: 1, foldTo: specs.length });
		// 流式正文是这一轮还在跑的**证据**，done 路径必须仍然什么都不折。
		expect(planRoundFold(specs, seg!, { isLiveSpec: liveOf })).toBeNull();
	});

	test("流式结束（去掉 streamingContent）后回到 done 路径，正文留在窗口外", () => {
		const streamed = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), streamingReplySpec("r1")];
		// 同一个正文元素，只是流式标记消失 —— 这就是「流式刚刚结束」的那一刻。
		const settled = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), replySpec("r1")];
		const [streamedSeg] = splitRoundSegments(streamed);
		const [settledSeg] = splitRoundSegments(settled);
		expect(planLiveRoundFold(streamed, streamedSeg!, { isLiveSpec: liveOf })).not.toBeNull();
		expect(planLiveRoundFold(settled, settledSeg!, { isLiveSpec: liveOf })).toBeNull();
		// done 折的是 [轮首+1, 最终回复)，正文（下标 3）留在外面。
		expect(planRoundFold(settled, settledSeg!, { isLiveSpec: liveOf })).toEqual({
			foldFrom: 1,
			foldTo: 3,
		});
	});

	test("过程元素太少时不开窗口（窗口比内容还高）", () => {
		const specs = [userSpec("u1"), toolSpec("t1", true)];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf })).toBeNull();
	});

	test("刚好达到下限时开窗口（边界）", () => {
		const specs = [userSpec("u1")];
		for (let i = 0; i < LIVE_FOLD_MIN_ELEMENTS; i++) specs.push(toolSpec(`t${i}`, true));
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf })).not.toBeNull();
	});

	test("读者手动展开过的轮不再自动折", () => {
		const specs = [userSpec("u1"), toolSpec("t1", true), toolSpec("t2"), toolSpec("t3")];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf, expanded: true })).toBeNull();
	});

	test("设置里关掉折叠则完全不折", () => {
		const specs = [userSpec("u1"), toolSpec("t1", true), toolSpec("t2"), toolSpec("t3")];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf, enabled: false })).toBeNull();
	});

	test("没有最终回复但也没人在跑（出错中断）→ 不折，别把错误藏进窗口", () => {
		// 断言的是「藏起来比露出来更危险」这条取舍。
		const specs = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), toolSpec("t3")];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf })).toBeNull();
	});

	test("⚠️ 没给活跃谓词时照常开窗口（调用方声明「没人在跑」时，别替它加限制）", () => {
		// 与「给了谓词但它判定没人在跑」相反：不传谓词是「我不知道/不关心」，
		// 此时按「这一轮确实没有最终回复」直接开窗口。这条边界容易写反，
		// 写反的后果是子代理会话（可能不传谓词）永远拿不到限高窗口。
		const specs = [userSpec("u1"), toolSpec("t1"), toolSpec("t2"), toolSpec("t3")];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!)).toEqual({ foldFrom: 1, foldTo: 4 });
	});

	test("自定义下限生效", () => {
		const specs = [userSpec("u1"), toolSpec("t1", true), toolSpec("t2", true)];
		const [seg] = splitRoundSegments(specs);
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf, minElements: 5 })).toBeNull();
		expect(planLiveRoundFold(specs, seg!, { isLiveSpec: liveOf, minElements: 2 })).not.toBeNull();
	});
});
