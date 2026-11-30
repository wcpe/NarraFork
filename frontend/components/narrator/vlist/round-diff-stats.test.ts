/**
 * round-diff-stats.test.ts —— 折叠头里的 `+12 −3` 从哪来、什么时候不该出现。
 *
 * 这段数据最危险的失败是**静默说谎**：把「没测量到」当成「没改动」，于是一次
 * 只跑了 Bash 的轮会显示 `+0 −0`，读者会以为这轮什么都没改。所以下面把
 * 三种缺数据的来源都钉住。
 */

import { describe, expect, it } from "bun:test";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import { sumRoundDiffStats } from "./round-group-compose";

function toolItem(diffStats?: unknown): { spec: ElementSpec } {
	return {
		spec: {
			kind: "tool-call",
			key: "k",
			data: diffStats === undefined ? { toolName: "Read" } : { toolName: "Edit", diffStats },
		} as ElementSpec,
	};
}

describe("sumRoundDiffStats", () => {
	it("把一轮里多个工具的行数相加", () => {
		const folded = [
			toolItem({ added: 23, removed: 0 }),
			toolItem({ added: 440, removed: 39 }),
		];
		expect(sumRoundDiffStats(folded)).toEqual({ added: 463, removed: 39 });
	});

	it("没有任何工具带行数时返回 undefined，而不是 +0 −0", () => {
		// 只读了文件、只跑了 Bash：一行都没测量到。显示 +0 −0 会让人以为这轮
		// 什么都没改，而真实情况是「不知道」。
		expect(sumRoundDiffStats([toolItem(), toolItem()])).toBeUndefined();
	});

	it("真的测到 0 行时保留 { added: 0, removed: 0 }", () => {
		// 与上一条的区别正是这个模块的关键：0 是一个测量结果，缺失不是。
		expect(sumRoundDiffStats([toolItem({ added: 0, removed: 0 })])).toEqual({
			added: 0,
			removed: 0,
		});
	});

	it("忽略半截或非数字的行数，不让它把总数算错", () => {
		const folded = [
			toolItem({ added: 10, removed: 2 }),
			toolItem({ added: 5 }), // 只有一半
			toolItem({ added: "x", removed: 1 }), // 非数字
			toolItem({ added: Number.NaN, removed: 1 }),
		];
		expect(sumRoundDiffStats(folded)).toEqual({ added: 10, removed: 2 });
	});

	it("只有一个方向有数字时不做部分求和", () => {
		// 一个方向缺失说明这一条根本不可信；单边相加会凭空放大一侧。
		expect(sumRoundDiffStats([toolItem({ added: 7 })])).toBeUndefined();
	});

	it("空的一轮返回 undefined", () => {
		expect(sumRoundDiffStats([])).toBeUndefined();
	});
});
