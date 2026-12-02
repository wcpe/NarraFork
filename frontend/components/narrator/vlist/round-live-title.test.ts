/**
 * round-live-title.test.ts —— 进行中轮的折叠头文案 + 进度样本投影。
 *
 * 两条契约值得单独守：
 *   1. **不编数字/不编话**：时长拿不到就不写，阶段短语为空就只说「正在处理」。
 *      一个正在跑的轮最忌讳显示「正在处理 0s」或「正在处理 · 正在处理」。
 *   2. **样本投影只认得出动作的元素**：`markdown` / `reasoning` 不是动作，
 *      混进去会让阶段判断偏向 "other"。
 */

import { describe, expect, test } from "bun:test";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import { buildLiveRoundTitle } from "./round-group-compose";
import { toProgressSamples } from "./round-progress-samples";

describe("buildLiveRoundTitle", () => {
	test("时长 + 阶段短语", () => {
		expect(buildLiveRoundTitle("正在处理", 1_026_000, "正在跑测试")).toBe(
			"正在处理 17m 6s · 正在跑测试",
		);
	});

	test("只有时长时不出分隔符尾巴", () => {
		expect(buildLiveRoundTitle("正在处理", 45_000, undefined)).toBe("正在处理 45s");
	});

	test("只有短语时不显示 0s（绝不编时长）", () => {
		// 没有时长时不用 ` · `：短语自己带语气，用空格连接读起来是一句话。
		expect(buildLiveRoundTitle("正在处理", undefined, "正在读文件")).toBe(
			"正在处理 正在读文件",
		);
	});

	test("两者都没有时退化成光秃秃的标签", () => {
		expect(buildLiveRoundTitle("正在处理", undefined, undefined)).toBe("正在处理");
	});

	test("空短语不产生 `正在处理 · ` 这种悬空分隔符", () => {
		expect(buildLiveRoundTitle("正在处理", undefined, "   ")).toBe("正在处理");
		expect(buildLiveRoundTitle("正在处理", 5_000, "")).toBe("正在处理 5s");
	});

	test("非正时长不显示（时钟回拨 / 未开始）", () => {
		expect(buildLiveRoundTitle("正在处理", 0, undefined)).toBe("正在处理");
		expect(buildLiveRoundTitle("正在处理", -100, undefined)).toBe("正在处理");
	});
});

/** 造一个工具元素。 */
function toolCall(toolName: string, input?: unknown): ElementSpec {
	return { kind: "tool-call", key: `k-${toolName}`, data: { toolName, inputJson: input } } as
		unknown as ElementSpec;
}

describe("toProgressSamples", () => {
	test("从 tool-call 的 data 里取工具名与输入", () => {
		const samples = toProgressSamples([toolCall("Read", { file_path: "/a/b.ts" })]);
		expect(samples).toEqual([{ toolName: "Read", input: { file_path: "/a/b.ts" } }]);
	});

	test("没有 inputJson 时只给工具名（不塞 undefined 字段）", () => {
		const samples = toProgressSamples([toolCall("Bash")]);
		expect(samples).toEqual([{ toolName: "Bash" }]);
	});

	test("跳过不是动作的元素（markdown / reasoning / turn-usage）", () => {
		const specs = [
			{ kind: "markdown", key: "m1", data: "正文" },
			{ kind: "reasoning", key: "r1", data: {} },
			{ kind: "turn-usage", key: "u1", data: {} },
			toolCall("Grep", { pattern: "foo" }),
		] as unknown as ElementSpec[];
		const samples = toProgressSamples(specs);
		expect(samples).toHaveLength(1);
		expect(samples[0]!.toolName).toBe("Grep");
	});

	test("按 kind 补出没有 toolName 的工具（Send / Agent / WebSearch）", () => {
		const specs = [
			{ kind: "communication-bubble", key: "c1", data: {} },
			{ kind: "subagent-card", key: "s1", data: {} },
			{ kind: "web-search", key: "w1", data: {} },
		] as unknown as ElementSpec[];
		expect(toProgressSamples(specs).map((s) => s.toolName)).toEqual([
			"Send",
			"Agent",
			"WebSearch",
		]);
	});

	test("保持原顺序（最后一项是最新动作）", () => {
		const specs = [toolCall("Read"), toolCall("Edit"), toolCall("Bash")];
		expect(toProgressSamples(specs).map((s) => s.toolName)).toEqual(["Read", "Edit", "Bash"]);
	});

	test("脏输入不抛错（null / 缺字段 / 非字符串工具名）", () => {
		const specs = [
			null,
			undefined,
			{},
			{ kind: 123 },
			{ kind: "tool-call", data: { toolName: 42 } },
			{ kind: "tool-call" },
		] as unknown as ElementSpec[];
		expect(() => toProgressSamples(specs)).not.toThrow();
		expect(toProgressSamples(specs)).toHaveLength(0);
	});

	test("空数组得到空样本（→ 短语为空 → 标题退化成标签）", () => {
		expect(toProgressSamples([])).toEqual([]);
	});
});
