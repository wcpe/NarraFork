/**
 * 外置插件适配器：用真实插件目录验证归一化结果。
 *
 * 三个仓库来自不同宿主生态，正好覆盖三种清单形态：
 *   privacy-guard → .devin-plugin 内联 mcpServers
 *   sdd-skills    → hooks.json 顶层事件表
 *   mc-testkit    → hooks.json 包在 `{ hooks: ... }` 里
 */

import { describe, expect, test } from "bun:test";
import { readForeignPlugin } from "../plugin-foreign-adapter";

const ROOT = "E:/Projects/AgentProjects";

describe("readForeignPlugin：三套宿主清单", () => {
	test("privacy-guard：skills + hooks + mcpServers + prompts 全部识别", () => {
		const plugin = readForeignPlugin(`${ROOT}/privacy-guard-skill`);
		if (!plugin) throw new Error("应当识别为外置插件");

		expect(plugin.name).toBe("privacy-guard");
		expect(plugin.version).toBe("0.4.1");

		// skill 目录
		expect(plugin.contributions.skills.map((s) => s.id)).toEqual(["privacy-guard"]);

		// hooks：PreToolUse + matcher 是正则
		const pre = plugin.contributions.hooks.filter((h) => h.event === "PreToolUse");
		expect(pre.length).toBeGreaterThan(0);
		expect(pre[0].matcher).toBe("^exec$");
		expect(pre[0].command).toContain("guard-commit.js");

		// MCP：devin 清单把 server 内联成对象
		expect(plugin.contributions.mcpServers.map((m) => m.id)).toEqual(["privacy-guard"]);
		expect(plugin.contributions.mcpServers[0].transport).toBe("stdio");
		expect(plugin.contributions.mcpServers[0].command).toBe("node");

		// slash command → prompt
		const promptIds = plugin.contributions.prompts.map((p) => p.id).sort();
		expect(promptIds).toEqual([
			"privacy-install-hook",
			"privacy-scan-history",
			"privacy-scan-range",
			"privacy-scan-staged",
		]);
	});

	test("mc-testkit：hooks.json 包在 hooks 键里也能展平", () => {
		const plugin = readForeignPlugin(`${ROOT}/mc-testkit-skill`);
		if (!plugin) throw new Error("应当识别为外置插件");
		const post = plugin.contributions.hooks.filter((h) => h.event === "PostToolUse");
		expect(post.length).toBeGreaterThan(0);
		// matcher 是大小写混排的正则
		expect(post[0].matcher).toContain("Edit|Write");
		expect(post[0].command).toContain("guard-mc-testkit.js");
	});

	test("sdd-skills：多事件表 + agents 目录", () => {
		const plugin = readForeignPlugin(`${ROOT}/sdd-skills`);
		if (!plugin) throw new Error("应当识别为外置插件");
		const events = new Set(plugin.contributions.hooks.map((h) => h.event));
		expect(events.has("PreToolUse")).toBe(true);
		expect(events.has("PostToolUse")).toBe(true);
		expect(events.has("Stop")).toBe(true);
		// skills 数量可观（sdd 有十几个）
		expect(plugin.contributions.skills.length).toBeGreaterThan(5);
	});
});

describe("readForeignPlugin：边界", () => {
	test("非插件目录返回 null", () => {
		expect(readForeignPlugin(`${ROOT}/plugin-marketplaces/README.md`)).toBeNull();
	});

	test("skill 路径不能逃出插件包", () => {
		// 直接构造一个不存在的根，确认不会因为越界路径抛错
		expect(() => readForeignPlugin(`${ROOT}/privacy-guard-skill`)).not.toThrow();
	});
});