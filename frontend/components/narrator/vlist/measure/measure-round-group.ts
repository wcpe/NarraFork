/**
 * measure-round-group.ts — 整轮折叠条（「已处理 2m 14s · 12.3k token」）的高度。
 *
 * ⚠️ 这是本功能与 Vantaloom 最关键的设计分歧，也是有意的分歧：
 *
 * 折叠条的**收起态高度是常量**（一行：chevron + 单行文本），完全不需要测量。
 * **展开态高度不在这里预测** —— 展开体是几十个已有的列表元素，逐个预测等于把
 * 整个高度模型重算一遍，且任何一个元件的测量与实际不符都会在这里放大成整轮错位。
 * 它由渲染层实测回填（`round-fold-heights.ts`，与 `vlist-trace-unknown-heights`
 * 同范式）。
 *
 * 因此本模块是纯算、零 DOM，可进 PURE_PATH_FILES。
 */

import type {
	MeasuredElement,
	PreparedBlock,
	RenderLod,
} from "@shared/pretext-layout/prepared-block";
import { traceMetrics } from "./measure-tool-run";
import type { RoundFoldMode } from "../round-group";

/** 折叠条的数据（由 adapter 在合成事件时填好）。 */
export type RoundGroupData = {
	/** 已拼好的标题（"已处理 2m 14s · 12.3k token"）。 */
	title: string;
	/** 折叠里的元素个数（零个时不该合成这个元素，见 round-group.ts）。 */
	childCount: number;
	/**
	 * 这一轮的文件改动行数。与 `title` 分开传，因为它是**可选且有方向的**数据：
	 * 缺失（没测量 / 只跑了 Bash / 老数据）时折叠头不显示这一段，而不是显示 +0 -0。
	 * 见 `shared/pretext-layout/tool-detail.ts` 的 `resolveFileDiffStats`。
	 */
	diffStats?: { added: number; removed: number };
	/**
	 * 折叠条形态：`done` = 已完成的轮；`live` = 正在跑的轮（限高窗口）。
	 *
	 * 渲染层据此决定两件事：盒内预览的高度上界（live 恒为
	 * {@link ROUND_LIVE_PREVIEW_MAX_HEIGHT}，done 用常量 260），以及头部是否
	 * 显示「正在处理」而非「已处理」。缺省按 `done` 处理（老数据兼容）。
	 */
	mode?: RoundFoldMode;
};

/** 折叠条的展开态（读者点开过）。 */
export type RoundGroupExpandState = {
	open?: boolean;
};

const EMPTY_FRAME = { blocks: [], contentHeight: 0, usedWidth: 0 } as const;

/**
 * 折叠条收起态高度：一行 xs 文本 + 上下各 1px（与按钮自己的 `padding: 1px 4px` 对齐）。
 *
 * ⚠️ 这里**不能**借用 `traceMetrics().countLineHeight`。那个常量是给 trace 的
 * 「计数行」（`<Group py={2}>`，上下各 2px）用的，与本组件的头部结构不同 ——
 * 借用它会凭空多出 2px。曾经就是这么写的，于是测量端报 24.16、真实 DOM 报
 * 24.8（根 div 继承行高）或 20（修正后），三个数互不相同；虚拟列表按测量值
 * 排版、实际按渲染值占位，差额随字号设置变化，表现为整页轻微晃动。
 *
 * 现在的契约与渲染端严格对齐（见 `RenderRoundGroup` 的按钮样式）：
 *   - 内容行盒 = `xsLine`（xs 文本在读者当前字号下的行高，随字号缩放）
 *   - 上下内边距各 1px
 *   - 呼吸点是绝对定位，不参与行高
 *
 * 两侧任何一处改动 padding 都必须同步改这里，`round-group-preview.test.ts` 会盯住。
 */
export function roundGroupHeaderHeight(): number {
	return traceMetrics().xsLine + ROUND_GROUP_HEADER_PADDING_Y * 2;
}

/**
 * 折叠条头部的上下内边距（px）。
 *
 * 必须与 `RenderRoundGroup` 里按钮的 `padding: 1px 4px` 中的纵向值一致 ——
 * 这是测量与渲染之间唯一需要手工对齐的数字，所以单独提出来并加注释。
 */
export const ROUND_GROUP_HEADER_PADDING_Y = 1;

/**
 * 测量一轮折叠条。
 *
 * 三态：
 *   - **收起**：一行头部，常量。
 *   - **盒内预览**（`open`）：头部 + **固定窗口高度**（`live` 用
 *     {@link ROUND_LIVE_PREVIEW_MAX_HEIGHT}，`done` 用
 *     {@link ROUND_DONE_PREVIEW_MAX_HEIGHT}）。窗口是个固定尺寸的滚动框，
 *     尺寸与框里装了多少内容无关 —— 所以这里可以一步给出最终高度，不必等实测。
 *     渲染层用同一对常量当 `height`，两边同源，展开时不会出现「先按一个高度画、
 *     再被实测改成另一个」的重排（那正是读者看到的抖动/缩放）。
 *   - **提升为完整行**：这一态不产生 `round-group` 元素（整轮回到内联），
 *     所以测量函数永远看不到它。
 *
 * @param data        折叠条数据（标题/子元素数/mode 决定窗口高度）
 * @param contentWidth 可用外宽
 * @param lod         渲染细节档位（L6 = 全展开档，此时不该有这个元素）
 * @param expandState `open` = 盒内预览中
 */
export function measureRoundGroup(
	data: RoundGroupData,
	contentWidth: number,
	_lod: RenderLod = 4,
	expandState: RoundGroupExpandState = {},
): MeasuredElement {
	const headerHeight = roundGroupHeaderHeight();
	if (!expandState.open) {
		return {
			height: headerHeight,
			blocks: [] as PreparedBlock[],
			frame: { ...EMPTY_FRAME, blocks: [] },
			contentWidth,
			usedWidth: contentWidth,
			roundPreviewOpen: false,
		} as MeasuredElement;
	}
	// 预览态：头部 + 固定窗口高度。
	//
	// 这里直接用**最终高度**而不是占位值：窗口是固定高度的滚动框（见
	// RenderRoundGroup 的 `height`），展开后尺寸就定死了，没有「先小后大」的
	// 过渡。算术值一步到位，实测回填也就不必再改写几何 —— 少一次重排，
	// 也就少一次抖动来源。
	//
	// 高度按 mode 取：进行中的轮与已完成轮的窗口高度本来就不同，测量与渲染
	// 必须用同一个数，否则那点差额会变成一次「展开后又被拉一下」的重排。
	const windowHeight =
		data.mode === "live" ? ROUND_LIVE_PREVIEW_MAX_HEIGHT : ROUND_DONE_PREVIEW_MAX_HEIGHT;
	const previewHeight = headerHeight + windowHeight;
	return {
		height: previewHeight,
		blocks: [] as PreparedBlock[],
		frame: { ...EMPTY_FRAME, blocks: [], contentHeight: previewHeight },
		contentWidth,
		usedWidth: contentWidth,
		// 让 shell 把这一行认成动态行（窗口内容仍由 ResizeObserver 兜底）。
		roundPreviewOpen: true,
	} as MeasuredElement;
}

/**
 * 进行中轮（限高窗口）展开时的高度上界（px）。
 *
 * 与已完成轮的 260 是两回事，但**不是**「越大越好」：这个窗口是读者正盯着看的
 * 工作现场，给太高就会把输入框和后续内容一并挤出屏幕，反而失去「限高」的意义。
 * 240 ≈ 12 行工具行：够看清当前在跑什么、以及它上一步做了什么，又保证一屏里
 * 还留得住别的东西。
 *
 * 比它更长的内容靠在框内滚动查看；单个工具卡想细看就点开它（框内展开，窗口
 * 仍是这个高度，卡片自己在框里长高）。
 */
export const ROUND_LIVE_PREVIEW_MAX_HEIGHT = 240;

/**
 * 已完成轮展开时的固定窗口高度（px）。
 *
 * 与 `RenderRoundGroup` 的 `ROUND_FOLD_PREVIEW_MAX_HEIGHT` 必须一致 ——
 * 这里是测量契约，那边是渲染值。两边用同一个数，展开后才不会出现
 * 「先按一个高度画、再被实测改成另一个」的跳动。
 */
export const ROUND_DONE_PREVIEW_MAX_HEIGHT = 260;

/** 折叠条自身高度与档位无关；保留此函数仅为兼容既有调用方。 */
export function roundFoldDisabledAtLod(_lod: RenderLod): boolean {
	// 折叠不再绑档位：它是独立开关（`narrafork_round_folding`），任意 LOD 都能开/关。
	return false;
}

export type { RoundGroupData as default };
