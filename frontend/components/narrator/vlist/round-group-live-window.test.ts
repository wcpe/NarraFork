/**
 * round-group-live-window.test.ts —— live 限高窗口的两个易错点。
 *
 * 两件事都在「点开看一眼」这个动作上：
 *
 *   1. **高度上界必须小到能共存**。窗口是读者正盯着的现场，给太高会把输入框和
 *      后续内容一起挤出屏幕，限高就失去意义。这里钉住一个上界，防止将来有人
 *      「顺手调大一点」把它变成整屏。
 *   2. **框内展开不能被贴底跟随顶走**。读者点开一张工具卡，卡片长高会改变
 *      scrollHeight；此时若机械贴底，他刚点开的内容会被自身的增高顶出视野上沿 ——
 *      看起来就像「点了之后内容消失了」。所以渲染层必须在框内交互后跳过一帧跟随。
 *
 * 第 2 条是行为契约，靠源码守卫钉住：这类缺陷单测很难复现（要真 DOM 与真实滚动
 * 几何），而退回去又是静默的 —— 界面上什么都不会报错。
 */

import { describe, expect, it } from "bun:test";
import { ROUND_LIVE_PREVIEW_MAX_HEIGHT as MEASURE_LIVE_MAX } from "./measure/measure-round-group";

const readRenderSource = () => Bun.file(new URL("./render/RenderRoundGroup.tsx", import.meta.url)).text();

describe("live 限高窗口：高度上界", () => {
	it("足够小，不至于把输入框和后续内容挤出屏幕", () => {
		// 「限高」的意义就是这个：读者正盯着的窗口不能吃掉大半屏。
		// 240 ≈ 12 行工具行，一屏里还留得住别的东西。
		expect(MEASURE_LIVE_MAX).toBeLessThanOrEqual(260);
		// 但也不能小到只够看两行、逼人一直滚 —— 它毕竟要显示当前在跑什么。
		expect(MEASURE_LIVE_MAX).toBeGreaterThanOrEqual(200);
	});

	it("渲染值直接复用测量端常量（不再两处各写一份字面量）", async () => {
		const source = await readRenderSource();
		// 渲染层从测量端 import 这对常量，所以两边在编译期就是同一个数 ——
		// 比过去「各写一份、靠断言对齐」更强：改了一边另一边自动跟上，不可能漂移。
		expect(source).toContain("ROUND_LIVE_PREVIEW_MAX_HEIGHT");
		expect(source).toContain("from \"../measure/measure-round-group\"");
		// 反例守卫：不要再出现本地字面量同名定义。
		expect(source).not.toMatch(/const\s+ROUND_LIVE_PREVIEW_MAX_HEIGHT\s*=\s*\d/);
	});
});

describe("live 限高窗口：框内展开", () => {
	it("框内容纳区挂了捕获阶段的点击委托", async () => {
		const source = await readRenderSource();
		expect(source).toMatch(/onClickCapture=\{handlePreviewInteraction\}/);
	});

	it("交互后跳过一帧贴底（否则刚展开的卡片会被顶出视野）", async () => {
		const source = await readRenderSource();
		// 标记必须是「消费一次就清掉」的形式，不能变成永久暂停跟随。
		expect(source).toMatch(/suppressFollowOnceRef\.current = true/);
		expect(source).toMatch(/if \(suppressFollowOnceRef\.current\) \{[\s\S]*?suppressFollowOnceRef\.current = false;[\s\S]*?return;/);
	});

	it("跟随贴底的 effect 里仍然只在贴底状态下才动手", async () => {
		const source = await readRenderSource();
		expect(source).toMatch(/if \(!open \|\| !isLive \|\| !pinnedToBottomRef\.current\) return;/);
	});
});
