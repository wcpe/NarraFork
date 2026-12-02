/**
 * measure-peer-message.ts —— 对等往来消息的高度。
 *
 * 正文走**真实文本测量**（pretext 的 `prepareWithSegments` + `measureLineStats`），
 * 不用字符宽度估算：正文是可变长的预格式化文本（`white-space: pre-wrap` +
 * `overflow-wrap: anywhere`），字符宽估算在中文、宽标点与英文长串混排时的误差
 * 足以让行重叠 —— 虚拟列表里那是可见的破相。
 *
 * 外层几何（头像、抬头、内边距）是常量，直接算。
 */

import { prepareWithSegments, measureLineStats } from "@chenglou/pretext";
import {
	DEFAULT_RENDER_LOD,
	type MeasuredElement,
	type PreparedBlock,
	type RenderLod,
} from "@shared/pretext-layout/prepared-block";
import { typographyMetrics } from "../pretext-fonts";

/** 头像位边长（与 RenderPeerMessage 的 AVATAR_SIZE 一致）。 */
const AVATAR_SIZE = 22;
/** 气泡上下内边距（各 7px，与渲染层一致）。 */
const BODY_PADDING_Y = 7;
/** 气泡上下边框（各 1px）。 */
const BODY_BORDER_Y = 1;
/** 气泡左右内边距（各 10px）。 */
const BODY_PADDING_X = 10;
/** 气泡左右边框（各 1px）。 */
const BODY_BORDER_X = 1;
/** 头像与气泡之间的水平间隙。 */
const AVATAR_GAP = 8;
/** 抬头行与气泡之间的间距。 */
const META_GAP = 3;
/** 气泡最多占可用宽度的比例（与渲染层的 maxWidth: 78% 一致）。 */
const BODY_MAX_WIDTH_RATIO = 0.78;
/**
 * 正文行数上限。
 *
 * 服务端已把预览截断到 400 字符，正常不会触及这个上限；设它是为了兜住异常
 * 数据（例如未截断的历史行）—— 一条超长往来消息把整屏顶走比截断更难排查。
 */
const MAX_BODY_LINES = 24;

export type MeasurePeerMessageInput = {
	preview?: string;
	fromName?: string;
	at?: number;
};

const EMPTY_FRAME = { blocks: [], contentHeight: 0, usedWidth: 0 } as const;

export function measurePeerMessage(
	input: MeasurePeerMessageInput,
	contentWidth: number,
	_lod: RenderLod = DEFAULT_RENDER_LOD,
): MeasuredElement {
	const metrics = typographyMetrics();
	const bodyLine = metrics.line.body;
	const metaLine = metrics.line.xs;

	// 气泡内宽：扣掉头像、间隙、内边距与边框，再按比例上限收敛。
	const bubbleOuterMax = Math.max(0, contentWidth * BODY_MAX_WIDTH_RATIO);
	const bubbleInner = Math.max(
		1,
		bubbleOuterMax - AVATAR_SIZE - AVATAR_GAP - BODY_PADDING_X * 2 - BODY_BORDER_X * 2,
	);

	const text = typeof input.preview === "string" ? input.preview : "";
	let lineCount = 1;
	if (text) {
		try {
			const prepared = prepareWithSegments(text, metrics.font.body);
			lineCount = Math.max(1, measureLineStats(prepared, bubbleInner).lineCount);
		} catch {
			// 测量器不可用（服务端渲染/测试桩）时退化成按行数计：宁可少算换行、
			// 让这一行矮一点，也不要抛错把整个布局打断。
			lineCount = Math.max(1, text.split("\n").length);
		}
	}
	lineCount = Math.min(lineCount, MAX_BODY_LINES);

	const metaHeight = metaLine + META_GAP;
	const bodyHeight = lineCount * bodyLine + BODY_PADDING_Y * 2 + BODY_BORDER_Y * 2;
	// 行高取「气泡高」与「头像高」的较大者：单行短消息时头像比气泡还高。
	const height = Math.max(metaHeight + bodyHeight, AVATAR_SIZE);

	return {
		height,
		blocks: [] as PreparedBlock[],
		frame: { ...EMPTY_FRAME, blocks: [], contentHeight: height, usedWidth: contentWidth },
		contentWidth,
		usedWidth: contentWidth,
	} as MeasuredElement;
}
