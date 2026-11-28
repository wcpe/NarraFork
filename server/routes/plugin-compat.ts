/**
 * 外置插件（Claude Code / Codex / Devin）兼容接口。
 *
 * 这一层只做"发现 + 适配 + 同步"，运行时仍由既有服务承担：
 *   - hook  → hook-service（执行时注入 PLUGIN_ROOT）
 *   - skill → skill-service（沿用 SKILL.md 解析）
 *   - MCP   → mcp manager（沿用 mcpServers 配置）
 */

import { existsSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import { NotFoundError, ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import { requireAdmin } from "../middleware/auth";
import {
	readForeignPlugin,
	type ForeignPluginManifest,
} from "../services/plugin-foreign-adapter";
import {
	removeForeignPluginHooks,
	syncForeignPluginHooks,
} from "../services/plugin-contribution-sync";
import {
	listAttachedPlugins,
	registerAttachedPlugin,
	unregisterAttachedPlugin,
} from "../services/plugin-foreign-registry";
import { removeForeignMcpServers, syncForeignMcpServers } from "../services/plugin-foreign-runtime";

export const pluginCompatRoutes = new Hono();

pluginCompatRoutes.use("/*", requireAdmin);

/** 扫描一个目录，返回它是不是可适配的外置插件。 */
const scanSchema = z.object({
	path: z.string().min(1).max(4_096),
});

pluginCompatRoutes.post("/scan", async (c) => {
	const body = await c.req.json();
	const parsed = scanSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError("Invalid scan request");

	const path = parsed.data.path;
	if (!existsSync(path)) throw new NotFoundError("Directory", path);

	const manifest = readForeignPlugin(path);
	if (!manifest)
		return c.json({ compatible: false, reason: "未找到 .claude-plugin / .codex-plugin / .devin-plugin 清单" });

	return c.json({ compatible: true, plugin: publicManifest(manifest) });
});

/** 把一个已适配的外置插件接入：同步 hook，并回报其余贡献点供界面展示。 */
pluginCompatRoutes.post("/attach", async (c) => {
	const body = await c.req.json();
	const parsed = z
		.object({ path: z.string().min(1).max(4_096), pluginId: z.string().min(1).max(256) })
		.safeParse(body);
	if (!parsed.success) throw new ValidationError("Invalid attach request");

	const manifest = readForeignPlugin(parsed.data.path);
	if (!manifest) throw new ValidationError("Directory is not a recognizable plugin");

	const sync = await syncForeignPluginHooks(parsed.data.pluginId, parsed.data.path);
	// 同时把 MCP 声明合并进设置，并登记插件，供技能列表标注来源与重新同步。
	const mcpCount = await syncForeignMcpServers(parsed.data.pluginId, parsed.data.path);
	await registerAttachedPlugin({
		pluginId: parsed.data.pluginId,
		path: parsed.data.path,
		name: manifest.name,
		version: manifest.version,
		flavor: manifest.flavor,
		attachedAt: new Date().toISOString(),
	});

	logger.info("Attached foreign plugin", {
		pluginId: parsed.data.pluginId,
		flavor: manifest.flavor,
		hooks: sync.created + sync.updated,
		mcpServers: mcpCount,
	});

	return c.json({
		plugin: publicManifest(manifest),
		sync: { ...sync, mcpServers: mcpCount },
	});
});

/** 断开：只移除该插件同步进来的 hook，用户自建的不受影响。 */
pluginCompatRoutes.post("/detach", async (c) => {
	const body = await c.req.json();
	const parsed = z.object({ pluginId: z.string().min(1).max(256) }).safeParse(body);
	if (!parsed.success) throw new ValidationError("Invalid detach request");

	const removed = await removeForeignPluginHooks(parsed.data.pluginId);
	// MCP 声明与登记一并撤销：用户手配的 server 不会被波及（按 sourcePluginId 精确匹配）。
	const removedMcp = removeForeignMcpServers(parsed.data.pluginId);
	await unregisterAttachedPlugin(parsed.data.pluginId);
	return c.json({ pluginId: parsed.data.pluginId, removed, removedMcpServers: removedMcp });
});

/** 已接入的外置插件列表（页面刷新时用）。 */
pluginCompatRoutes.get("/attached", async (c) => {
	const plugins = await listAttachedPlugins();
	return c.json({ plugins });
});

/** 剥掉绝对路径，只给界面它需要的字段。 */
function publicManifest(manifest: ForeignPluginManifest) {
	return {
		flavor: manifest.flavor,
		name: manifest.name,
		version: manifest.version,
		description: manifest.description,
		author: manifest.author,
		homepage: manifest.homepage,
		repository: manifest.repository,
		diagnostics: manifest.diagnostics,
		contributions: {
			skills: manifest.contributions.skills,
			hooks: manifest.contributions.hooks.map((hook) => ({
				id: hook.id,
				event: hook.event,
				matcher: hook.matcher,
				timeoutSeconds: hook.timeoutSeconds,
			})),
			mcpServers: manifest.contributions.mcpServers,
			prompts: manifest.contributions.prompts,
			agents: manifest.contributions.agents,
		},
	};
}