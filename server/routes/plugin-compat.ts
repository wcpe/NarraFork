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
	clearForeignPluginCache,
	readForeignPlugin,
	type ForeignPluginManifest,
} from "../services/plugin-foreign-adapter";
import {
	removeForeignPluginHooks,
	syncForeignPluginHooks,
} from "../services/plugin-contribution-sync";
import {
	getAttachedPlugin,
	listAttachedPlugins,
	registerAttachedPlugin,
	setPluginEnabled,
	unregisterAttachedPlugin,
} from "../services/plugin-foreign-registry";
import { removeForeignMcpServers, syncForeignMcpServers } from "../services/plugin-foreign-runtime";
import { discoverForeignPlugins } from "../services/plugin-foreign-discovery";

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

	// 用户点"扫描"就是要看磁盘现状，所以先放弃缓存再读，避免版本刚变时看到旧结果。
	clearForeignPluginCache();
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
		// 接入即启用；已接入过的保留原开关状态（见 registerAttachedPlugin）。
		enabled: true,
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

/**
 * 断开：移除登记、该插件的 hook 与 MCP 声明。
 *
 * 三步按"先外部资源、后登记"的顺序执行，并把失败收敛成明确结果：
 * 登记是唯一的事实来源，因此**必须最后删**——中途失败时登记还在，
 * 用户重试 detach 就能把残留清干净，而不是留下"没登记却还在拦人"的 hook。
 * 用户手配的 hook / server 全程不受影响（按 sourcePluginId 精确匹配）。
 */
pluginCompatRoutes.post("/detach", async (c) => {
	const body = await c.req.json();
	const parsed = z.object({ pluginId: z.string().min(1).max(256) }).safeParse(body);
	if (!parsed.success) throw new ValidationError("Invalid detach request");

	const pluginId = parsed.data.pluginId;
	const steps: string[] = [];
	try {
		const removed = await removeForeignPluginHooks(pluginId);
		steps.push(`hooks:${removed}`);
		const removedMcp = removeForeignMcpServers(pluginId);
		steps.push(`mcp:${removedMcp}`);
		// 最后删登记：前两步失败时登记仍在，重试可继续清理。
		await unregisterAttachedPlugin(pluginId);
		steps.push("registry:removed");

		logger.info("Detached foreign plugin", { pluginId, steps: steps.join(",") });
		return c.json({
			pluginId,
			removed,
			removedMcpServers: removedMcp,
			completed: true,
		});
	} catch (error) {
		// 已完成的步骤照实回报，让调用方知道残留到什么程度。
		logger.error("Detach failed partway", {
			pluginId,
			steps: steps.join(","),
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				pluginId,
				completed: false,
				completedSteps: steps,
				step: "detach",
				detail: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

/**
 * 启用 / 禁用（三态开关的中间态）。
 *
 * 禁用保留登记与配置，只把 hook 与 MCP 从运行时撤下：重新启用时按登记的
 * 目录重新同步即可，不必重新扫描接入。这与原生插件的 enable/disable 对齐。
 */
pluginCompatRoutes.post("/enabled", async (c) => {
	const body = await c.req.json();
	const parsed = z
		.object({ pluginId: z.string().min(1).max(256), enabled: z.boolean() })
		.safeParse(body);
	if (!parsed.success) throw new ValidationError("Invalid toggle request");

	const { pluginId, enabled } = parsed.data;
	const existing = await getAttachedPlugin(pluginId);
	if (!existing) throw new NotFoundError("Foreign plugin", pluginId);

	if (enabled) {
		// 重新启用：按登记目录重放 hook 与 MCP（目录可能已升级，顺带刷新）。
		const sync = await syncForeignPluginHooks(pluginId, existing.path);
		const mcpCount = await syncForeignMcpServers(pluginId, existing.path);
		await setPluginEnabled(pluginId, true);
		return c.json({
			pluginId,
			enabled: true,
			hooks: sync.created + sync.updated,
			mcpServers: mcpCount,
		});
	}

	// 禁用：撤下运行时痕迹，但登记保留。
	const removed = await removeForeignPluginHooks(pluginId);
	const removedMcp = removeForeignMcpServers(pluginId);
	await setPluginEnabled(pluginId, false);
	logger.info("Disabled foreign plugin", { pluginId, removed, removedMcp });
	return c.json({ pluginId, enabled: false, removed, removedMcpServers: removedMcp });
});

/** 已接入的外置插件列表（页面刷新时用）。 */
pluginCompatRoutes.get("/attached", async (c) => {
	const plugins = await listAttachedPlugins();
	return c.json({ plugins });
});

/**
 * 自动发现：扫描 Claude Code / Codex 的默认插件安装位置。
 *
 * 不需要请求体；结果按宿主目录去重，并交叉标注接入状态，
 * 让界面能把"装了但没接入"的插件直接列出来一键接入。
 */
pluginCompatRoutes.get("/discovered", async (c) => {
	const plugins = await discoverForeignPlugins();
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