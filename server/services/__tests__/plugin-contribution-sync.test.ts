/**
 * 外置插件 hook 同步：幂等、只动自己的行、插件升级就地更新。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb, getTestDb } from "../../../tests/setup";
import { hooks } from "../../db/schema";

const { db, sqlite } = getTestDb();
// 服务内部 import 的是 `server/db`；测试库是内存实例，必须把它换过去，
// 否则写入落到另一个库、断言查到 0 行。
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));

const { removeForeignPluginHooks, syncForeignPluginHooks } = await import(
	"../plugin-contribution-sync"
);
const PLUGIN_ID = "com.wcpe.privacy-guard";
const ROOT = "E:/Projects/AgentProjects/privacy-guard-skill";

beforeEach(() => cleanDb(sqlite));

describe("syncForeignPluginHooks", () => {
	test("首次同步写入插件声明的 hook，并标注来源", async () => {
		const result = await syncForeignPluginHooks(PLUGIN_ID, ROOT);
		expect(result.created).toBeGreaterThan(0);
		expect(result.removed).toBe(0);

		const rows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, PLUGIN_ID));
		expect(rows.length).toBe(result.created);
		// 来源与版本都记下了，界面据此显示"由 xxx 插件提供"
		expect(rows[0].sourcePluginVersion).toBe("0.4.1");
		// matcher 保留原始正则，交给 matchesMatcher 解释
		expect(rows[0].matcher).toBe("^exec$");
	});

	test("重复同步是幂等的：不产生重复行、不制造 updated 抖动", async () => {
		const first = await syncForeignPluginHooks(PLUGIN_ID, ROOT);
		const second = await syncForeignPluginHooks(PLUGIN_ID, ROOT);
		expect(second.created).toBe(0);
		expect(second.updated).toBe(0);
		expect(second.removed).toBe(0);

		const rows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, PLUGIN_ID));
		expect(rows.length).toBe(first.created);
	});

	test("不动用户手工配置的 hook", async () => {
		const now = new Date().toISOString();
		await db.insert(hooks).values({
			id: "user-hook",
			projectId: null,
			event: "PreToolUse",
			matcher: "^exec$",
			type: "command",
			command: "echo mine",
			timeout: 30,
			enabled: true,
			sortOrder: 0,
			sourcePluginId: null,
			createdAt: now,
			updatedAt: now,
		});

		await syncForeignPluginHooks(PLUGIN_ID, ROOT);
		// 插件也可能声明 ^exec$，但两者是不同的行（用户那条 source_plugin_id 为 null）
		const mine = await db.select().from(hooks).where(eq(hooks.id, "user-hook"));
		expect(mine).toHaveLength(1);
		expect(mine[0].command).toBe("echo mine");
	});

	test("移除插件时只删它自己写的 hook", async () => {
		await syncForeignPluginHooks(PLUGIN_ID, ROOT);
		const now = new Date().toISOString();
		await db.insert(hooks).values({
			id: "user-hook-2",
			projectId: null,
			event: "Stop",
			matcher: "",
			type: "command",
			command: "echo mine",
			timeout: 30,
			enabled: true,
			sortOrder: 0,
			sourcePluginId: null,
			createdAt: now,
			updatedAt: now,
		});

		const removed = await removeForeignPluginHooks(PLUGIN_ID);
		expect(removed).toBeGreaterThan(0);

		const pluginRows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, PLUGIN_ID));
		expect(pluginRows).toHaveLength(0);
		const userRows = await db.select().from(hooks).where(eq(hooks.id, "user-hook-2"));
		expect(userRows).toHaveLength(1);
	});

	test("无法识别的目录不写入任何东西", async () => {
		const result = await syncForeignPluginHooks("com.example.none", "E:/Projects/AgentProjects/plugin-marketplaces");
		expect(result.created).toBe(0);
		expect(result.updated).toBe(0);
		expect(result.removed).toBe(0);
		const rows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, "com.example.none"));
		expect(rows).toHaveLength(0);
	});
});