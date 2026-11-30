/**
 * turn-progress-phrase.test.ts —— 进度小结的判定规则。
 *
 * 这段逻辑的价值全在"别乱说"：它不调用模型，所以任何错误都是**确定性地**
 * 显示给读者。下面钉住三件事：阶段怎么判、抖动怎么压、没有信息时宁可不说。
 */

import { describe, expect, it } from "bun:test";
import { describeTurnProgress, type ProgressToolSample } from "./turn-progress-phrase";

/** 测试用翻译器：把 key 原样返回，带对象时附在其后，便于断言选了哪个键。 */
const t = (key: string, values?: Record<string, unknown>) =>
	values ? `${key}:${String(values.subject)}` : key;

const read = (path: string): ProgressToolSample => ({
	toolName: "Read",
	input: { file_path: path },
});
const edit = (path: string): ProgressToolSample => ({
	toolName: "Edit",
	input: { file_path: path },
});
const bash = (command: string): ProgressToolSample => ({
	toolName: "Bash",
	input: { command },
});

describe("describeTurnProgress", () => {
	it("没有工具调用时不编造短语", () => {
		// 刚进入一轮、还在思考时，调用方应显示原状态标签而不是"正在工作"。
		expect(describeTurnProgress([], t)).toBeUndefined();
	});

	it("连续读文件时给出读文件阶段与最近的文件名", () => {
		const phrase = describeTurnProgress(
			[read("a.ts"), read("b.ts"), read("src/server/services/recent-tabs-service.ts")],
			t,
		);
		expect(phrase?.dominant).toBe("reading");
		expect(phrase?.text).toContain("turnProgress.readingWith");
		expect(phrase?.text).toContain("recent-tabs-service.ts");
	});

	it("过长路径只保留尾部，避免一句话被路径占满", () => {
		const long = `some/very/deep/${"nested-dir/".repeat(8)}target-file.ts`;
		const phrase = describeTurnProgress([read(long)], t);
		expect(phrase?.text).toContain("target-file.ts");
		expect(phrase?.text).toContain("…");
		// 整句不应把原始长路径原样带出（那正是要避免的）。
		expect(phrase?.text).not.toContain(long);
	});

	it("识别测试/构建命令，与普通命令区分开", () => {
		expect(describeTurnProgress([bash("bun test src")], t)?.dominant).toBe("testing");
		expect(describeTurnProgress([bash("bun run build")], t)?.dominant).toBe("testing");
		expect(describeTurnProgress([bash("ls -la")], t)?.dominant).toBe("running");
	});

	it("主导阶段按窗口内多数决定，不被最后一步带偏", () => {
		// 读了 4 个文件，最后跑了一条命令：读者看到"读文件"才对。
		const phrase = describeTurnProgress(
			[read("a.ts"), read("b.ts"), read("c.ts"), read("d.ts"), bash("ls")],
			t,
		);
		expect(phrase?.dominant).toBe("reading");
	});

	it("同票时取最新发生的阶段，回答的是「现在」", () => {
		const phrase = describeTurnProgress([read("a.ts"), edit("b.ts")], t);
		expect(phrase?.dominant).toBe("editing");
	});

	it("只统计最近窗口，早期阶段不会污染当前判断", () => {
		// 很早以前改过文件，最近一直在读：应该说读文件。
		const samples = [
			edit("old.ts"),
			...Array.from({ length: 8 }, (_, i) => read(`f${i}.ts`)),
		];
		expect(describeTurnProgress(samples, t)?.dominant).toBe("reading");
	});

	it("搜索类工具带上检索词", () => {
		const phrase = describeTurnProgress(
			[{ toolName: "Grep", input: { pattern: "resolveCompactModel" } }],
			t,
		);
		expect(phrase?.dominant).toBe("searching");
		expect(phrase?.text).toContain("resolveCompactModel");
	});

	it("未知工具归入 other，仍然给出一句可读的话", () => {
		const phrase = describeTurnProgress([{ toolName: "SomeFutureTool" }], t);
		expect(phrase?.dominant).toBe("other");
		expect(phrase?.text).toBe("turnProgress.other");
	});
});
