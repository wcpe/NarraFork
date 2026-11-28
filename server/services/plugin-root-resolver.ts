/**
 * 插件根目录解析（供 hook / skill / MCP 等"插件提供的能力"使用）。
 *
 * 这里刻意不依赖 `PluginCatalog` 或 `PluginManager`：那些是重量级单例，
 * 在 hook 执行路径上引入会把插件初始化顺序变成 hook 的前置条件。
 * 本模块只读 `current.json` 指针，按 `<root>/packages/<id>/<version>/<hash>`
 * 拼出已安装插件的包根，找不到就返回 null（调用方按"没有插件根"处理）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getNarraforkPath } from "../lib/narrafork-home";
import { logger } from "../lib/logger";

interface CurrentPointer {
	version: number;
	plugins: Record<string, { version: string; hash: string }>;
}

function readPointer(pluginsRoot: string): CurrentPointer | null {
	const path = join(pluginsRoot, "current.json");
	try {
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as CurrentPointer;
		if (!parsed || typeof parsed !== "object" || typeof parsed.plugins !== "object") return null;
		return parsed;
	} catch (error) {
		logger.warn("Unreadable plugin current.json; plugin-provided hooks will not resolve their root", {
			path,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * 已安装插件（当前版本）的包根目录，找不到返回 null。
 *
 * `pluginId` 来自 hook 行的 `source_plugin_id`（由插件同步逻辑写入）。
 */
export function resolvePluginPackageRoot(pluginId: string | null | undefined): string | null {
	const id = pluginId?.trim();
	if (!id) return null;
	const pluginsRoot = getNarraforkPath("plugins");

	// 原生插件：包在 `<root>/packages/<id>/<version>/<hash>`，由 current.json 指针定位。
	const pointer = readPointer(pluginsRoot);
	const entry = pointer?.plugins?.[id];
	if (entry?.version && entry?.hash) {
		const path = resolve(pluginsRoot, "packages", id, entry.version, entry.hash);
		if (existsSync(path)) return path;
	}

	// 外置插件（[CC] / Codex / Devin）不复制进 packages，而是原地引用接入时的目录，
	// 登记在 foreign-plugins.json 里。少了这一步，插件 hook 永远拿不到 PLUGIN_ROOT，
	// 命令会被 `${PLUGIN_ROOT}` 判空后静默跳过。
	const foreign = readForeignPointer(pluginsRoot)?.[id];
	if (!foreign?.path) return null;
	const foreignPath = resolve(foreign.path);
	return existsSync(foreignPath) ? foreignPath : null;
}

/** 外置插件登记：`foreign-plugins.json` 里 id → 目录。 */
function readForeignPointer(pluginsRoot: string): Record<string, { path?: string }> | null {
	const path = join(pluginsRoot, "foreign-plugins.json");
	try {
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as {
			plugins?: Array<{ pluginId?: string; path?: string }>;
		};
		if (!Array.isArray(parsed?.plugins)) return null;
		const out: Record<string, { path?: string }> = {};
		for (const item of parsed.plugins) {
			if (typeof item?.pluginId === "string" && typeof item?.path === "string")
				out[item.pluginId] = { path: item.path };
		}
		return out;
	} catch (error) {
		logger.warn("Unreadable foreign plugin registry; plugin-provided hooks cannot resolve their root", {
			path,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * 给外置插件提供的 hook 进程注入的环境变量。
 *
 * 外置插件（[CC] / Codex / Devin）的 `hooks.json` 用
 * `${DEVIN_PLUGIN_ROOT:-${PLUGIN_ROOT:-$CLAUDE_PLUGIN_ROOT}}` 定位自己的脚本，
 * 因此四个名字都要给，缺一个就会让对应生态的 hook 找不到文件而静默跳过。
 * 非插件来源的 hook 不注入任何东西，保持原有行为。
 */
export function pluginRootEnv(
	pluginId: string | null | undefined,
	packageRoot: string | null | undefined,
): Record<string, string> {
	if (!pluginId?.trim() || !packageRoot) return {};
	return {
		NARRAFORK_PLUGIN_ROOT: packageRoot,
		PLUGIN_ROOT: packageRoot,
		CLAUDE_PLUGIN_ROOT: packageRoot,
		DEVIN_PLUGIN_ROOT: packageRoot,
	};
}
