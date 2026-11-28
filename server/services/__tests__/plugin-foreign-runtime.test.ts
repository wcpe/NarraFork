/**
 * 外置插件的运行时接入：MCP 声明落进设置、技能目录对外可见、断开后干净移除。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb, getTestDb } from "../../../tests/setup";
import { settings } from "../../lib/settings";

const { db, sqlite } = getTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));

const {
	foreignSkillRoots,
	removeForeignMcpServers,
	syncForeignMcpServers,
} = await import("../plugin-foreign-runtime");
const {
	listAttachedPlugins,
	registerAttachedPlugin,
	unregisterAttachedPlugin,
} = await import("../plugin-foreign-registry");

const PLUGIN_ID = "compat.privacy-guard";
const ROOT = "E:/Projects/AgentProjects/privacy-guard-skill";

beforeEach(() => {
	cleanDb(sqlite);
	// 每个用例从没有插件 server 的状态出发。
	settings.mcpServers = [];
	// 清理登记，避免用例间串味。
	return unregisterAttachedPlugin(PLUGIN_ID).then(() => undefined);
});

describe("syncForeignMcpServers", () => {
	test("把插件声明的 MCP server 合并进设置，并标注来源", async () => {
		const count = await syncForeignMcpServers(PLUGIN_ID, ROOT);
		expect(count).toBe(1);
		const servers = settings.mcpServers ?? [];
		expect(servers).toHaveLength(1);
		expect(servers[0].sourcePluginId).toBe(PLUGIN_ID);
		expect(servers[0].command).toBe("node");
		// 相对路径要按插件包根解析，否则进程起不来
		expect(servers[0].args?.[0]).toContain("mcp");
		expect(servers[0].args?.[0]).not.toStartWith("./");
	});

	test("重复接入不产生重复条目", async () => {
		await syncForeignMcpServers(PLUGIN_ID, ROOT);
		await syncForeignMcpServers(PLUGIN_ID, ROOT);
		expect(settings.mcpServers ?? []).toHaveLength(1);
	});

	test("不动用户手配的 MCP server", async () => {
		settings.mcpServers = [
			{ id: "mine", name: "mine", transport: "stdio", command: "echo", enabled: true },
		];
		await syncForeignMcpServers(PLUGIN_ID, ROOT);
		const servers = settings.mcpServers ?? [];
		expect(servers).toHaveLength(2);
		expect(servers.some((s) => s.id === "mine")).toBe(true);
	});

	test("断开只移除插件自己的 server", async () => {
		settings.mcpServers = [
			{ id: "mine", name: "mine", transport: "stdio", command: "echo", enabled: true },
		];
		await syncForeignMcpServers(PLUGIN_ID, ROOT);
		const removed = removeForeignMcpServers(PLUGIN_ID);
		expect(removed).toBe(1);
		const servers = settings.mcpServers ?? [];
		expect(servers).toHaveLength(1);
		expect(servers[0].id).toBe("mine");
	});
});

describe("登记与技能目录", () => {
	test("登记后可列出，注销后消失", async () => {
		await registerAttachedPlugin({
			pluginId: PLUGIN_ID,
			path: ROOT,
			name: "privacy-guard",
			version: "0.4.1",
			flavor: "claude",
			attachedAt: new Date().toISOString(),
		});
		expect((await listAttachedPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(true);
		await unregisterAttachedPlugin(PLUGIN_ID);
		expect((await listAttachedPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(false);
	});

	test("技能根指向插件包内的 skills 目录", async () => {
		const roots = await foreignSkillRoots([{ pluginId: PLUGIN_ID, path: ROOT }]);
		expect(roots).toHaveLength(1);
		expect(roots[0].name).toBe("privacy-guard");
		expect(roots[0].dir.replace(/\\/g, "/")).toContain("skills/privacy-guard");
	});
});