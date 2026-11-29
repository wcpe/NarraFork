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
			enabled: true,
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

describe("三态开关", () => {
	test("禁用后不再出现在已启用列表，但登记仍在", async () => {
		const { listEnabledPlugins, setPluginEnabled } = await import("../plugin-foreign-registry");
		await registerAttachedPlugin({
			pluginId: PLUGIN_ID,
			path: ROOT,
			name: "privacy-guard",
			version: "0.4.1",
			flavor: "claude",
			attachedAt: new Date().toISOString(),
			enabled: true,
		});

		expect((await listEnabledPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(true);
		await setPluginEnabled(PLUGIN_ID, false);
		// 关键：已启用列表里没了，但整份登记还在——这就是"禁用 ≠ 未接入"。
		expect((await listEnabledPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(false);
		expect((await listAttachedPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(true);

		await setPluginEnabled(PLUGIN_ID, true);
		expect((await listEnabledPlugins()).some((p) => p.pluginId === PLUGIN_ID)).toBe(true);
	});

	test("重新接入不会把已禁用的插件又打开", async () => {
		const { setPluginEnabled } = await import("../plugin-foreign-registry");
		const entry = {
			pluginId: PLUGIN_ID,
			path: ROOT,
			name: "privacy-guard",
			version: "0.4.1",
			flavor: "claude" as const,
			attachedAt: new Date().toISOString(),
			enabled: true,
		};
		await registerAttachedPlugin(entry);
		await setPluginEnabled(PLUGIN_ID, false);
		// 插件升级后重扫接入：用户手动关掉的状态必须保留。
		await registerAttachedPlugin({ ...entry, version: "0.5.0" });
		const found = (await listAttachedPlugins()).find((p) => p.pluginId === PLUGIN_ID);
		expect(found?.enabled).toBe(false);
		expect(found?.version).toBe("0.5.0");
	});

	test("未接入的 id 切换启用返回 undefined", async () => {
		const { setPluginEnabled } = await import("../plugin-foreign-registry");
		expect(await setPluginEnabled("compat.nope", true)).toBeUndefined();
	});
});