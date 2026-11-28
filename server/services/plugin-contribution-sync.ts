/**
 * 外置插件贡献同步。
 *
 * 职责：把已适配的外置插件声明（hook / skill / MCP）落到 NarraFork 的既有存储上，
 * 并打上 `source_plugin_id` 标记，让界面能显示"由 xxx 插件提供"。
 *
 * 设计取舍：
 *   - hook 是**有状态**的（存库、可单独禁用），因此同步是幂等的"对齐"而非覆盖；
 *   - skill / MCP 是**无状态**的声明，直接由插件目录读取，不落库，
 *     避免用户手改后被下一次同步悄悄改回去。
 */

import { eq, isNotNull } from "drizzle-orm";
import { db } from "../db";
import { hooks } from "../db/schema";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { readForeignPlugin, type ForeignPluginManifest } from "./plugin-foreign-adapter";

export interface SyncResult {
	pluginId: string;
	/** 新建的 hook 行数。 */
	created: number;
	/** 更新（命令或 matcher 变化）的 hook 行数。 */
	updated: number;
	/** 插件不再声明而被删除的 hook 行数。 */
	removed: number;
	/** 同步时的诊断（路径越界、解析失败等）。 */
	diagnostics: string[];
}

/**
 * 把一份外置插件的 hook 声明同步为 hook 行。
 *
 * 幂等：同一插件重复同步不会产生重复行；插件升级后命令变化会就地更新；
 * 插件删掉的 hook 会被移除——**只删该插件自己写的行**，用户自建 hook 不受影响。
 */
export async function syncForeignPluginHooks(
	pluginId: string,
	packageRoot: string,
): Promise<SyncResult> {
	const manifest = readForeignPlugin(packageRoot);
	const result: SyncResult = {
		pluginId,
		created: 0,
		updated: 0,
		removed: 0,
		diagnostics: manifest?.diagnostics ?? [],
	};
	if (!manifest) {
		logger.warn("Plugin has no recognizable manifest; nothing to sync", { pluginId, packageRoot });
		return result;
	}

	const desired = manifest.contributions.hooks;
	const now = new Date().toISOString();

	// 只读取该插件写过的行，用户的 hook（source_plugin_id 为 null）永远不在此列。
	const existing = await db.select().from(hooks).where(eq(hooks.sourcePluginId, pluginId));

	/** 用 (event, matcher) 作为稳定键：命令变化属于"更新"而不是"换一条"。 */
	const keyOf = (event: string, matcher: string) => `${event}\u0000${matcher}`;
	const existingByKey = new Map(existing.map((row) => [keyOf(row.event, row.matcher), row]));
	const seen = new Set<string>();

	for (const contribution of desired) {
		const key = keyOf(contribution.event, contribution.matcher);
		seen.add(key);
		const current = existingByKey.get(key);
		if (!current) {
			await db.insert(hooks).values({
				id: generateId(),
				projectId: null,
				event: contribution.event as typeof hooks.$inferInsert.event,
				matcher: contribution.matcher,
				type: "command",
				command: contribution.command,
				timeout: contribution.timeoutSeconds,
				enabled: true,
				sortOrder: 0,
				sourcePluginId: pluginId,
				sourcePluginVersion: manifest.version,
				createdAt: now,
				updatedAt: now,
			});
			result.created += 1;
			continue;
		}
		// 命令或版本变了才写，避免每次启动都制造 updated_at 抖动。
		if (current.command !== contribution.command || current.sourcePluginVersion !== manifest.version) {
			await db
				.update(hooks)
				.set({
					command: contribution.command,
					timeout: contribution.timeoutSeconds,
					sourcePluginVersion: manifest.version,
					updatedAt: now,
				})
				.where(eq(hooks.id, current.id));
			result.updated += 1;
		}
	}

	for (const row of existing) {
		if (seen.has(keyOf(row.event, row.matcher))) continue;
		await db.delete(hooks).where(eq(hooks.id, row.id));
		result.removed += 1;
	}

	return result;
}

/** 移除某插件同步进来的全部 hook（插件被禁用或卸载时调用）。 */
export async function removeForeignPluginHooks(pluginId: string): Promise<number> {
	const rows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, pluginId));
	for (const row of rows) await db.delete(hooks).where(eq(hooks.id, row.id));
	return rows.length;
}

/** 该插件当前落库的 hook 数量（供界面展示与诊断）。 */
export async function countForeignPluginHooks(pluginId: string): Promise<number> {
	const rows = await db.select().from(hooks).where(eq(hooks.sourcePluginId, pluginId));
	return rows.length;
}

/** 所有由插件提供的 hook（`source_plugin_id` 非空），供界面标注来源。 */
export async function listPluginProvidedHooks() {
	return db.select().from(hooks).where(isNotNull(hooks.sourcePluginId));
}

export type { ForeignPluginManifest };
