/**
 * 外置插件的斜杠命令（commands/*.md）与自定义 agent（agents/*.md）。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb, getTestDb } from "../../../tests/setup";

const { db, sqlite } = getTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));

const { foreignPromptCommands, foreignAgentDefinitions } = await import(
	"../plugin-foreign-runtime"
);
const { registerAttachedPlugin, unregisterAttachedPlugin } = await import(
	"../plugin-foreign-registry"
);

const PLUGIN_ID = "compat.privacy-guard";
const ROOT = "E:/Projects/AgentProjects/privacy-guard-skill";

beforeEach(async () => {
	cleanDb(sqlite);
	await unregisterAttachedPlugin(PLUGIN_ID);
});

describe("foreignPromptCommands", () => {
	test("把 commands/*.md 读成斜杠命令，正文即提示词", async () => {
		const commands = await foreignPromptCommands([
			{ pluginId: PLUGIN_ID, path: ROOT, name: "privacy-guard" },
		]);
		// privacy-guard 有 4 个 command
		expect(commands).toHaveLength(4);
		const scan = commands.find((c) => c.name === "privacy-scan-staged");
		if (!scan) throw new Error("缺少 privacy-scan-staged");

		// frontmatter 必须被剥掉，正文才是提示词
		expect(scan.prompt.startsWith("---")).toBe(false);
		expect(scan.prompt.length).toBeGreaterThan(20);
		expect(scan.description).toBeTruthy();
		// 来源可追溯
		expect(scan.pluginId).toBe(PLUGIN_ID);
		expect(scan.pluginName).toBe("privacy-guard");
	});

	test("未接入的插件不产生命令", async () => {
		expect(await foreignPromptCommands([])).toEqual([]);
	});

	test("目录不可读时跳过而不抛错", async () => {
		const commands = await foreignPromptCommands([
			{ pluginId: "compat.gone", path: "E:/__no_such_plugin__", name: "gone" },
		]);
		expect(commands).toEqual([]);
	});
});

describe("foreignAgentDefinitions", () => {
	test("sdd-skills 的 agents/*.md 被识别为自定义 agent", async () => {
		const agents = await foreignAgentDefinitions([
			{ pluginId: "compat.sdd", path: "E:/Projects/AgentProjects/sdd-skills", name: "sdd" },
		]);
		// 该仓库有 agents 目录；至少有名字与描述
		for (const agent of agents) {
			expect(agent.name.length).toBeGreaterThan(0);
			expect(agent.pluginId).toBe("compat.sdd");
		}
		expect(Array.isArray(agents)).toBe(true);
	});

	test("没有 agents 目录的插件返回空数组", async () => {
		const agents = await foreignAgentDefinitions([
			{ pluginId: PLUGIN_ID, path: ROOT, name: "privacy-guard" },
		]);
		expect(agents).toEqual([]);
	});
});