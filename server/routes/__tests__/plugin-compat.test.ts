/**
 * 插件兼容路由的端到端验证。
 *
 * 这里直接调用路由（而不是起 HTTP 服务）：验证的是"真实插件目录 → 归一化清单"
 * 这条链路，认证与网络由既有中间件覆盖，不在本用例范围内。
 *
 * 注意加载顺序：`pluginCompatRoutes` 必须在 `mock.module` 之后**动态**导入，
 * 否则它在模块图里已经绑定了真实的 `requireAdmin`，mock 不会生效。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanDb, getTestDb } from "../../../tests/setup";

const { db, sqlite } = getTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
// 路由带 requireAdmin；这里放行，只验证业务链路（鉴权本身有独立测试）。
mock.module("../../middleware/auth", () => ({
	requireAdmin: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const { pluginCompatRoutes } = await import("../plugin-compat");
const { buildAppErrorResponse } = await import("../../lib/app-error-response");

// 生产里 AppError → HTTP 状态码由 app.onError 完成；单独 fetch router 时不会经过它，
// 这里挂同样的处理，让断言反映真实响应。
pluginCompatRoutes.onError((err, c) => buildAppErrorResponse(err, c) ?? c.json({ error: String(err) }, 500));

const ROOT = "E:/Projects/AgentProjects";

beforeEach(() => cleanDb(sqlite));

async function call(method: "scan" | "attach" | "detach", body: unknown) {
	const request = new Request(`http://localhost/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const response = await pluginCompatRoutes.fetch(request);
	const text = await response.text();
	return {
		status: response.status,
		json: text && (text.startsWith("{") || text.startsWith("["))
			? (JSON.parse(text) as Record<string, unknown>)
			: {},
	};
}

describe("plugin-compat 路由", () => {
	test("scan 识别真实插件并返回贡献点", async () => {
		const result = await call("scan", { path: `${ROOT}/privacy-guard-skill` });
		expect(result.status).toBe(200);
		expect(result.json.compatible).toBe(true);
		const plugin = result.json.plugin as Record<string, unknown>;
		expect(plugin.name).toBe("privacy-guard");
		expect(plugin.flavor).toBe("claude");
		const contributions = plugin.contributions as Record<string, unknown[]>;
		expect(contributions.hooks.length).toBeGreaterThan(0);
		expect(contributions.skills.length).toBe(1);
		expect(contributions.mcpServers.length).toBe(1);
		expect(contributions.prompts.length).toBe(4);
	});

	test("scan 对非插件目录返回 compatible:false", async () => {
		const result = await call("scan", { path: `${ROOT}/plugin-marketplaces` });
		expect(result.status).toBe(200);
		expect(result.json.compatible).toBe(false);
	});

	test("scan 对不存在的路径返回 404", async () => {
		const result = await call("scan", { path: `${ROOT}/__does_not_exist__` });
		expect(result.status).toBe(404);
	});

	test("attach 同步 hook，detach 只移除该插件的", async () => {
		const attach = await call("attach", {
			path: `${ROOT}/privacy-guard-skill`,
			pluginId: "compat.privacy-guard",
		});
		expect(attach.status).toBe(200);
		const sync = attach.json.sync as { created: number };
		expect(sync.created).toBeGreaterThan(0);

		const detach = await call("detach", { pluginId: "compat.privacy-guard" });
		expect(detach.status).toBe(200);
		expect((detach.json as { removed: number }).removed).toBe(sync.created);
	});

	test("discovered 返回插件数组（测试 HOME 隔离，通常为空）", async () => {
		// 测试进程的 HOME 被 preload 隔离，里面不会有 .claude/.codex 插件目录；
		// 这里验证的是路由接线：GET /discovered → 200 + { plugins: [...] }。
		// 扫描逻辑本身的覆盖在 plugin-foreign-discovery.test.ts。
		const response = await pluginCompatRoutes.fetch(new Request("http://localhost/discovered"));
		expect(response.status).toBe(200);
		const json = (await response.json()) as { plugins: unknown[] };
		expect(Array.isArray(json.plugins)).toBe(true);
	});
});