/**
 * round-chunk.test.ts —— chunk 分段与折叠形态。
 *
 * 这里守的是本轮重构的核心契约：**chunk 的边界由「连续过程元素串」决定，
 * 而不是由「用户回合」或「最终回复」决定**。曾经的实现以最后一条正文为界，
 * 于是 agent 在工具之间说一句「我来看一下」就让整轮被判为已完成、窗口塌陷，
 * 下一个工具到达又重新开窗 —— 读者看到的是「反复收纳进去又脱离」。
 *
 * 三条必须成立的：
 *   1. 中途的过程文字**断开** chunk，正文留在外面（照搬 Devin）；
 *   2. 断开后的两个串各自成块，形态互不影响；
 *   3. 末块没有活跃元素时**不折**（出错中断要把残骸留在视野里）。
 */

import { describe, expect, test } from "bun:test";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import { planChunkFold, splitChunkSpans } from "./round-group";

/** 造一个元素；`live` 挂在 opts 上，由测试自己的谓词读。 */
function spec(kind: string, key: string, live = false): ElementSpec {
	return { kind, key, data: null, ...(live ? { opts: { live: true } } : {}) } as ElementSpec;
}

const isLive = (s: ElementSpec) => s.opts?.live === true;

const tool = (key: string, live = false) => spec("tool-call", key, live);
const text = (key: string, live = false) => spec("markdown", key, live);
const user = (key: string) => spec("message-bubble", key);

describe("splitChunkSpans", () => {
	test("连续工具合成一个块", () => {
		const specs = [user("u"), tool("t1"), tool("t2"), text("m")];
		expect(splitChunkSpans(specs)).toEqual([{ from: 1, to: 3, live: false }]);
	});

	test("中途的正文断开块 —— 这是「反复进出窗口」的根因所在", () => {
		// 传统实现会把 [t1, mid, t2] 当成「一轮的过程」，mid 成为最终回复后
		// 整轮塌陷；按 chunk 分段，正文让两个块各自独立。
		const specs = [user("u"), tool("t1"), text("mid"), tool("t2")];
		expect(splitChunkSpans(specs)).toEqual([
			{ from: 1, to: 2, live: false },
			{ from: 3, to: 4, live: true },
		]);
	});

	test("末尾的过程元素串标记为 live", () => {
		const specs = [tool("t1"), tool("t2")];
		expect(splitChunkSpans(specs)).toEqual([{ from: 0, to: 2, live: true }]);
	});

	test("以非过程元素收尾时，前一个串不是 live", () => {
		const specs = [tool("t1"), text("m")];
		expect(splitChunkSpans(specs)).toEqual([{ from: 0, to: 1, live: false }]);
	});

	test("连续用户气泡不产生块（引导合并因此天然成立）", () => {
		const specs = [user("u1"), user("u2"), user("u3"), tool("t1")];
		expect(splitChunkSpans(specs)).toEqual([{ from: 3, to: 4, live: true }]);
	});

	test("没有任何过程元素 → 空", () => {
		expect(splitChunkSpans([user("u1"), text("m"), user("u2")])).toEqual([]);
		expect(splitChunkSpans([])).toEqual([]);
	});
});

describe("planChunkFold", () => {
	const plan = (
		specs: ElementSpec[],
		spanIndex = 0,
		options?: Parameters<typeof planChunkFold>[2],
	) => {
		const spans = splitChunkSpans(specs);
		return planChunkFold(specs, spans[spanIndex]!, options);
	};

	test("已完成块：整串收起，mode = done", () => {
		const specs = [tool("t1"), tool("t2"), text("m")];
		expect(plan(specs)).toEqual({ foldFrom: 0, foldTo: 2, mode: "done" });
	});

	test("有活跃元素：mode = live", () => {
		const specs = [tool("t1", true)];
		expect(plan(specs, 0, { isLiveSpec: isLive })).toEqual({
			foldFrom: 0,
			foldTo: 1,
			mode: "live",
		});
	});

	test("过程文字落地的瞬间，块仍在、仍旧 live —— 不再塌陷", () => {
		const before = [tool("t1", true)];
		const after = [tool("t1", true), text("mid"), tool("t2", true)];
		// 文字到达前：一个 live 块。
		expect(plan(before, 0, { isLiveSpec: isLive })?.mode).toBe("live");
		// 文字到达后：第一块变成 done，第二块是新的 live 块。窗口没有消失，
		// 只是过程文字把它切成了两段 —— 这是 Devin 的行为。
		const spans = splitChunkSpans(after);
		expect(spans.length).toBe(2);
		expect(planChunkFold(after, spans[0]!, { isLiveSpec: isLive })?.mode).toBe("done");
		expect(planChunkFold(after, spans[1]!, { isLiveSpec: isLive })?.mode).toBe("live");
	});

	test("历史块恒为 done —— 陈旧的活跃标记不该让它显示「正在处理」", () => {
		// 位置优先于活跃度：早已结束的串里若还留着 live 标记（工具被中断没走完、
		// 流式 key 未清理），按活跃判 live 会让历史轮读起来像「正在处理三天前那轮」。
		const specs = [tool("t1", true), text("m")];
		expect(plan(specs, 0, { isLiveSpec: isLive })?.mode).toBe("done");
	});

	test("末块没有活跃元素时仍然折叠（形态落成 done）—— 拉扯已被根治", () => {
		// 旧行为是「视为出错中断 → 不折」，那让同一块在不同帧里折/不折来回翻。
		const specs = [tool("t1"), tool("t2")];
		expect(plan(specs, 0, { isLiveSpec: isLive })).toEqual({
			foldFrom: 0,
			foldTo: 2,
			mode: "done",
		});
	});

	test("开关关闭 → 不折", () => {
		const specs = [tool("t1"), tool("t2"), text("m")];
		expect(plan(specs, 0, { enabled: false })).toBeNull();
	});

	test("读者提升为完整行 → 不折", () => {
		const specs = [tool("t1"), tool("t2"), text("m")];
		expect(plan(specs, 0, { expanded: true })).toBeNull();
	});

	test("只有一个元素也照折（门槛是 1，避免「先出现一行再被收纳」）", () => {
		const specs = [tool("t1"), text("m")];
		expect(plan(specs)).toEqual({ foldFrom: 0, foldTo: 1, mode: "done" });
	});

	/**
	 * 「拉扯」的完整复现。
	 *
	 * 用户报告：新消息会先冲出来、然后又被收回去。这是**几何跳变**，不是形态标注错误 ——
	 * 每次 `planChunkFold` 从「折」变成「不折」（返回 null），整块的内容就会从一行标题
	 * 展开成满屏工具卡，然后下一次又折回去。
	 *
	 * 关键点：一旦某个块在某次渲染里被折叠过，它在后续任何渲染里**都必须继续被折叠**
	 * （除非读者显式提升为完整行）。否则读者看到的就是「冲出来 → 收回去」的拉扯。
	 */
	test("末块先折后不折 —— 这正是拉扯的根因，现在恒折所以不会发生", () => {
		// 修复前：第 1 帧返回 null（块炸开成满屏）→ 第 2 帧折起来 → 第 3 帧又炸开。
		// 修复后：三帧全都折着，只在 live/done 之间切形态，几何上没有任何位移。
		const frame1 = [user("u"), tool("t1"), tool("t2")];
		expect(plan(frame1, 0, { isLiveSpec: isLive })).toEqual({
			foldFrom: 1,
			foldTo: 3,
			mode: "done",
		});

		const frame2 = [user("u"), tool("t1"), tool("t2"), text("m", true)];
		expect(plan(frame2, 0, { isLiveSpec: isLive })?.mode).toBe("done");

		const frame3 = [user("u"), tool("t1"), tool("t2"), text("m")];
		expect(plan(frame3, 0, { isLiveSpec: isLive })?.mode).toBe("done");
	});

	test("末尾块恒折叠 —— 折叠决策不允许在 live/done/中断之间反复翻转", () => {
		// 上面那条记录的是**当前**行为（会拉扯）。这条是修复后的契约：
		// 末尾块只要攒够了过程元素，就始终折起来，形态在 live/done 之间切换即可。
		const frames = [
			[user("u"), tool("t1"), tool("t2")], // 工具跑完
			[user("u"), tool("t1"), tool("t2"), text("m", true)], // 正文流式中
			[user("u"), tool("t1"), tool("t2"), text("m")], // 正文落地
			[user("u"), tool("t1"), tool("t2"), text("m"), tool("t3")], // 又来了工具
			[user("u"), tool("t1"), tool("t2"), text("m"), tool("t3"), text("m2", true)], // 再流式
		];
		for (const frame of frames) {
			const fold = plan(frame, 0, { isLiveSpec: isLive });
			expect(fold).not.toBeNull();
			expect(fold!.foldFrom).toBe(1);
			expect(fold!.foldTo).toBe(3);
		}
	});

	/**
	 * 单调性：逐帧追加元素时，任何一帧都不得出现「裸过程元素」。
	 *
	 * 这是「拉扯」的通用形式化。只要某个块在某一帧没被折起来，它的内容就会
	 * 从一行标题炸开成满屏卡片；下一帧又折回去 —— 读者看到的就是拉扯。
	 * 所以真正的契约不是「某几个特定序列不抖」，而是：**任何前缀的任何时刻，
	 * 所有过程元素都必须在某个折叠区间里**。
	 */
	test("单调性：任意前缀下所有过程元素都被折叠覆盖（不存在裸卡片帧）", () => {
		const additions: ElementSpec[] = [
			tool("t1", true),
			tool("t2", true),
			text("m1", true),
			text("m1"),
			tool("t3", true),
			tool("t4"),
			text("m2", true),
			text("m2"),
			tool("t5"),
			user("u2"),
			tool("t6", true),
		];
		for (let n = 0; n <= additions.length; n++) {
			const specs = [user("u"), ...additions.slice(0, n)];
			const spans = splitChunkSpans(specs);
			// 每个过程元素串都必须被某个折叠区间覆盖。
			for (const span of spans) {
				const fold = planChunkFold(specs, span, { isLiveSpec: isLive });
				expect({ 帧: n, 起点: span.from, 已折叠: fold !== null }).toEqual({
					帧: n,
					起点: span.from,
					已折叠: true,
				});
			}
		}
	});

	test("幂等：同一输入反复计算得到完全相同的结果", () => {
		const specs = [user("u"), tool("t1"), tool("t2"), text("m", true)];
		const a = splitChunkSpans(specs);
		const b = splitChunkSpans(specs);
		expect(a).toEqual(b);
		for (let i = 0; i < a.length; i++) {
			expect(planChunkFold(specs, a[i]!, { isLiveSpec: isLive })).toEqual(
				planChunkFold(specs, b[i]!, { isLiveSpec: isLive }),
			);
		}
	});
});
