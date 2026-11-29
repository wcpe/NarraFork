/**
 * 已接入外置插件的登记。
 *
 * 为什么单独一个文件而不是塞进插件的 `state.json`：
 * 原生插件的状态由 `PluginStateStore` 管理，其记录形状带权限、安装身份等字段；
 * 外置插件只是"一个目录 + 一份归一化清单"，把它塞进同一份文档会让两套
 * 生命周期互相牵制（原生插件重置状态时会连带丢掉外置登记）。
 *
 * 写入策略：单文件、原子替换（临时文件 + rename），与项目里其它状态文件一致。
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getNarraforkPath } from "../lib/narrafork-home";
import { logger } from "../lib/logger";

export interface AttachedForeignPlugin {
	/** 宿主侧的稳定 id，例如 `compat.privacy-guard`。 */
	pluginId: string;
	/** 插件目录绝对路径（重新同步时要用）。 */
	path: string;
	name: string;
	version: string;
	flavor: "claude" | "codex" | "devin";
	attachedAt: string;
	/**
	 * 三态开关里的"开/关"。
	 *
	 * 与原生插件的 enable/disable 对齐：禁用时**保留登记与配置**，只是不再
	 * 同步 hook、不合并 MCP、不出现在技能与斜杠命令里。这样临时关掉一个护栏
	 * 不需要断开重扫，重新启用时也不必重新走接入流程。
	 *
	 * 第三态"未接入"不是这里的字段——那就是不在登记里。
	 */
	enabled: boolean;
}

interface RegistryDocument {
	version: 1;
	plugins: AttachedForeignPlugin[];
}

const EMPTY: RegistryDocument = { version: 1, plugins: [] };

function registryPath(): string {
	return join(getNarraforkPath("plugins"), "foreign-plugins.json");
}

export async function readRegistry(): Promise<RegistryDocument> {
	const path = registryPath();
	try {
		if (!existsSync(path)) return EMPTY;
		const parsed = JSON.parse(await readFile(path, "utf8")) as RegistryDocument;
		if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.plugins)) return EMPTY;
		// 旧登记没有 enabled 字段：缺省视为启用，保持升级前后行为一致。
		return {
			version: 1,
			plugins: parsed.plugins.map((item) => ({ ...item, enabled: item.enabled !== false })),
		};
	} catch (error) {
		logger.warn("Unreadable foreign plugin registry; treating as empty", {
			error: error instanceof Error ? error.message : String(error),
		});
		return EMPTY;
	}
}

async function writeRegistry(doc: RegistryDocument): Promise<void> {
	const path = registryPath();
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, JSON.stringify(doc, null, 2), "utf8");
	await rename(tmp, path);
}

/** 登记（同 id 覆盖，用于升级后刷新版本）。已接入的插件保留原有开关状态。 */
export async function registerAttachedPlugin(entry: AttachedForeignPlugin): Promise<void> {
	const doc = await readRegistry();
	const existing = doc.plugins.find((item) => item.pluginId === entry.pluginId);
	// 重新接入（如插件升级后重扫）不应把用户手动关掉的插件又打开。
	const next = doc.plugins.filter((item) => item.pluginId !== entry.pluginId);
	next.push({ ...entry, enabled: existing ? existing.enabled : entry.enabled });
	await writeRegistry({ version: 1, plugins: next });
}

/** 注销并返回被移除的记录（没有则 undefined）。 */
export async function unregisterAttachedPlugin(
	pluginId: string,
): Promise<AttachedForeignPlugin | undefined> {
	const doc = await readRegistry();
	const found = doc.plugins.find((item) => item.pluginId === pluginId);
	if (!found) return undefined;
	await writeRegistry({
		version: 1,
		plugins: doc.plugins.filter((item) => item.pluginId !== pluginId),
	});
	return found;
}

export async function listAttachedPlugins(): Promise<AttachedForeignPlugin[]> {
	return (await readRegistry()).plugins;
}

/**
 * 只返回**已启用**的插件。
 *
 * 所有运行时读取（hook 同步、MCP 合并、技能列表、斜杠命令）都走这个入口，
 * 因此"禁用"只需要改登记里的一个布尔值，不必去清理各处的派生数据。
 */
export async function listEnabledPlugins(): Promise<AttachedForeignPlugin[]> {
	return (await readRegistry()).plugins.filter((item) => item.enabled !== false);
}

/** 切换启用状态；插件未接入时返回 undefined。 */
export async function setPluginEnabled(
	pluginId: string,
	enabled: boolean,
): Promise<AttachedForeignPlugin | undefined> {
	const doc = await readRegistry();
	const target = doc.plugins.find((item) => item.pluginId === pluginId);
	if (!target) return undefined;
	const updated: AttachedForeignPlugin = { ...target, enabled };
	await writeRegistry({
		version: 1,
		plugins: doc.plugins.map((item) => (item.pluginId === pluginId ? updated : item)),
	});
	return updated;
}

export async function getAttachedPlugin(
	pluginId: string,
): Promise<AttachedForeignPlugin | undefined> {
	return (await readRegistry()).plugins.find((item) => item.pluginId === pluginId);
}
