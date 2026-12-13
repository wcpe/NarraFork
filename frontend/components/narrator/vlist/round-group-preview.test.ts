/**
 * round-group-preview.test.ts — 盒内预览态的两条承重不变量。
 *
 * 1. **预览态必须被认成动态行**。折叠条的 blocks 恒为空，走通用的
 *    `hasUnpredictableBlock(measured.blocks)` 会恒为 false —— 于是预览体被裁在
 *    占位高度里、下方内容不下移。这是本设计最容易静默失效的一条。
 * 2. **收起态绝不能被认成动态行**。否则一行常量高度也进实测通道，白白给每个
 *    完成的轮引入一次 ResizeObserver 与一次几何重算。
 */

import { describe, expect, it } from "bun:test";
import type { MeasuredElement } from "@shared/pretext-layout/prepared-block";
import {
	measureRoundGroup,
	ROUND_DONE_PREVIEW_MAX_HEIGHT,
	ROUND_LIVE_PREVIEW_MAX_HEIGHT,
	roundGroupHeaderHeight,
} from "./measure/measure-round-group";
import {
	hostsUnpredictableBlock,
	UNKNOWN_HEIGHT_FORWARDING_KINDS,
} from "./vlist-unpredictable-blocks";

function base(height: number): MeasuredElement {
	return {
		height,
		blocks: [],
		frame: { blocks: [], contentHeight: height, usedWidth: 400 },
		contentWidth: 400,
		usedWidth: 400,
	};
}

const data = { title: "已处理 2m 14s", childCount: 12 };

const readRenderSource = () =>
	Bun.file(new URL("./render/RenderRoundGroup.tsx", import.meta.url)).text();

describe("round-group 的盒内预览态", () => {
	it("round-group 在动态行白名单里", () => {
		expect(UNKNOWN_HEIGHT_FORWARDING_KINDS.has("round-group")).toBe(true);
	});

	it("⚠️ 预览态 → 认成动态行（预览高度靠实测覆盖）", () => {
		const measured = measureRoundGroup(data, 400, 4, { open: true });
		expect(hostsUnpredictableBlock("round-group", measured)).toBe(true);
	});

	it("⚠️ 收起态 → 不是动态行（常量高度，不进实测通道）", () => {
		const measured = measureRoundGroup(data, 400, 4, {});
		expect(hostsUnpredictableBlock("round-group", measured)).toBe(false);
	});

	it("预览态高度 = 头部 + 固定窗口高度（一步到位，不做从小到大过渡）", () => {
		const closed = measureRoundGroup(data, 400, 4, {});
		const open = measureRoundGroup(data, 400, 4, { open: true });
		// 窗口是固定高度的滚动框，展开即最终尺寸；测量端必须给出同一个数，
		// 否则会出现「先按占位画、再被实测拉大」的重排（读者看到的是缩放）。
		expect(open.height).toBe(closed.height + ROUND_DONE_PREVIEW_MAX_HEIGHT);
		expect(open.height).toBeGreaterThan(closed.height);
	});

	it("进行中的轮用 live 窗口高度，已完成轮用 done 窗口高度", () => {
		const doneOpen = measureRoundGroup({ ...data, mode: "done" }, 400, 4, { open: true });
		const liveOpen = measureRoundGroup({ ...data, mode: "live" }, 400, 4, { open: true });
		const header = measureRoundGroup(data, 400, 4, {}).height;
		expect(doneOpen.height).toBe(header + ROUND_DONE_PREVIEW_MAX_HEIGHT);
		expect(liveOpen.height).toBe(header + ROUND_LIVE_PREVIEW_MAX_HEIGHT);
		// 两者刻意不同：进行中的窗口要更矮，给输入框和后续内容留位置。
		expect(ROUND_LIVE_PREVIEW_MAX_HEIGHT).toBeLessThan(ROUND_DONE_PREVIEW_MAX_HEIGHT);
	});

	it("固定窗口高度足够大，能当滚动框而不是一行", () => {
		expect(ROUND_DONE_PREVIEW_MAX_HEIGHT).toBeGreaterThanOrEqual(200);
		expect(ROUND_LIVE_PREVIEW_MAX_HEIGHT).toBeGreaterThanOrEqual(200);
	});

	it("blocks 恒为空（这正是不能走通用判据的原因）", () => {
		expect(measureRoundGroup(data, 400, 4, { open: true }).blocks).toEqual([]);
		expect(measureRoundGroup(data, 400, 4, {}).blocks).toEqual([]);
	});

	it("高度与 data 无关（标题长短不改变一行的高度）", () => {
		const short = measureRoundGroup({ title: "已处理", childCount: 1 }, 400, 4, {});
		const long = measureRoundGroup(
			{ title: "已处理 11h 45m 12s · 999k token，还有很长很长的一段文字", childCount: 99 },
			400,
			4,
			{},
		);
		expect(long.height).toBe(short.height);
	});

	it("⭐ 收起态高度与 mode 完全无关 —— 抖动从根源消失", () => {
		// 这是 chunk 重构的核心承诺：收起态**永远**是一行常量高度。
		//
		// 旧实现里 live 块默认展开、且展开高度是 240（done 是 260），于是一块在
		// live↔done 之间结算时，这一行的高度就跳一次、虚拟列表跟着重排 —— 读者
		// 看到的就是「收进去又弹出来」。现在默认态恒为收起，且 live/done 共用
		// 同一条收起高度，几何上没有任何可跳的空间。
		const live = measureRoundGroup({ ...data, mode: "live" }, 400, 4, {});
		const done = measureRoundGroup({ ...data, mode: "done" }, 400, 4, {});
		const unset = measureRoundGroup(data, 400, 4, {});
		expect(live.height).toBe(done.height);
		expect(live.height).toBe(unset.height);
		// 而且它就等于头部常量本身（没有隐藏的 padding 或额外行）。
		expect(live.height).toBe(roundGroupHeaderHeight());
	});

	it("⭐ 渲染层必须显式采用测量端高度，不得让浏览器排版决定", async () => {
		// 这条守的是「测量值 == 渲染值」这个更根本的契约。
		//
		// 渲染层若用 inline-flex + 文本行高，浏览器算出的高度取决于字体度量
		// （12px 字号下文本行盒 15px、line-height 18.6px、flex 拉伸到 18px…），
		// 而测量端用 `xsLine + 2` 的算术模型 —— 两者永远对不齐，且差额随读者的
		// 字号设置变化。后果是虚拟列表按一个数排版、DOM 按另一个数占位，累计
		// 误差表现为滚动时的轻微晃动。
		//
		// 唯一稳定的做法：渲染层直接 `height: roundGroupHeaderHeight()`。
		const source = await readRenderSource();
		expect(source).toContain("const headerHeight = roundGroupHeaderHeight();");
		expect(source).toMatch(/height:\s*headerHeight/);
		// 反例守卫：不能再出现按 mode 分支的高度表达式。
		expect(source).not.toMatch(/height:\s*isLive\s*\?/);
	});
});

describe("通用判据的行为（对照，确保专门分支确实必要）", () => {
	it("空 blocks 的元素在通用判据下恒不是动态行", () => {
		// `base` 模拟「如果走通用分支」会得到的结论。
		expect(hostsUnpredictableBlock("markdown", base(100))).toBe(false);
	});
});
