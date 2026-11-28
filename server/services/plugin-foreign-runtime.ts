/**
 * 外置插件声明的 MCP server 与技能的运行时接入。
 *
 * hook 走的是"落库 + 执行时注入"的路径；MCP 与技能不同：
 *   - MCP 由 `settings.mcpServers` 驱动，因此接入就是把声明合并进设置，
 *     断开时按 `sourcePluginId` 精确摘除；
 *   - 技能由目录扫描驱动，因此接入就是提供一个"额外扫描根"，
 *     NarraFork 既有的 skill-service 解析逻辑完全复用。
 *
 * 两处都只做"提供数据"，不复制既有实现。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "../lib/logger";
import { saveSettings, settings } from "../lib/settings";
import type { McpServerConfig } from "../lib/settings/types";
import { readForeignPlugin } from "./plugin-foreign-adapter";

/** 插件声明的 MCP server 在设置里的稳定 id，避免与用户手配的 server 撞号。 */
function mcpIdFor(pluginId: string, serverId: string): string {
	return `${pluginId}:${serverId}`;
}

/**
 * 把插件声明的 MCP server 合并进设置。
 *
 * 幂等：同 id 覆盖（插件升级后命令变化会生效），其它用户配置原样保留。
 * 返回写入的 server 数量。
 */
export async function syncForeignMcpServers(
	pluginId: string,
	packageRoot: string,
): Promise<number> {
	const manifest = readForeignPlugin(packageRoot);
	if (!manifest) return 0;

	const existing: McpServerConfig[] = Array.isArray(settings.mcpServers)
		? settings.mcpServers
		: [];
	// 先摘掉这个插件之前写的条目，再按当前声明重建：插件删掉的 server 会随之消失。
	const kept = existing.filter((server) => server.sourcePluginId !== pluginId);

	const added: McpServerConfig[] = [];
	for (const server of manifest.contributions.mcpServers) {
		const id = mcpIdFor(pluginId, server.id);
		// 插件里写的相对路径（如 `./mcp/x.mjs`）要按插件包根解析，否则进程起不来。
		const args = server.args.map((arg) =>
			arg.startsWith("./") || arg.startsWith("../") ? join(packageRoot, arg) : arg,
		);
		added.push({
			id,
			name: `${manifest.name} · ${server.id}`,
			transport: server.transport === "streamable-http" ? "streamable-http" : (server.transport as McpServerConfig["transport"]),
			...(server.command !== undefined && { command: server.command }),
			...(args.length > 0 && { args }),
			...(server.url !== undefined && { url: server.url }),
			...(server.env !== undefined && { env: server.env }),
			// 插件提供的 server 默认按需加载，避免装上一个插件就拖慢每次请求。
			mode: "auto",
			enabled: true,
			sourcePluginId: pluginId,
		});
	}

	if (added.length === 0 && kept.length === existing.length) return 0;
	settings.mcpServers = [...kept, ...added];
	saveSettings(settings);
	logger.info("Synced foreign plugin MCP servers", { pluginId, count: added.length });
	return added.length;
}

/** 断开：移除该插件声明过的全部 MCP server，用户手配的不受影响。 */
export function removeForeignMcpServers(pluginId: string): number {
	const existing: McpServerConfig[] = Array.isArray(settings.mcpServers)
		? settings.mcpServers
		: [];
	const kept = existing.filter((server) => server.sourcePluginId !== pluginId);
	const removed = existing.length - kept.length;
	if (removed === 0) return 0;
	settings.mcpServers = kept;
	saveSettings(settings);
	logger.info("Removed foreign plugin MCP servers", { pluginId, removed });
	return removed;
}

/**
 * 已接入插件提供的额外技能扫描根。
 *
 * 返回 `{ pluginId, dir }` 列表，供技能列表合并与来源标注使用。
 */
export async function foreignSkillRoots(
	attached: Array<{ pluginId: string; path: string }>,
): Promise<Array<{ pluginId: string; name: string; dir: string }>> {
	const out: Array<{ pluginId: string; name: string; dir: string }> = [];
	for (const item of attached) {
		const manifest = readForeignPlugin(item.path);
		if (!manifest) continue;
		for (const skill of manifest.contributions.skills) {
			out.push({
				pluginId: item.pluginId,
				name: skill.id,
				dir: join(item.path, skill.path),
			});
		}
	}
	return out;
}

/** 插件 agents/*.md 读出的自定义 agent 定义。 */
export interface ForeignAgentDefinition {
	name: string;
	description?: string;
	/** 相对插件包根的 markdown 路径。 */
	path: string;
	pluginId: string;
	pluginName: string;
}

/**
 * 读已接入插件声明的自定义 agent。
 *
 * NarraFork 的 variant 命名空间本来就留了 `subagent:<custom>`，因此这里只需
 * 给出名字与描述，具体运行时仍复用既有的 subagent 机制。
 */
export async function foreignAgentDefinitions(
	attached: Array<{ pluginId: string; path: string; name: string }>,
): Promise<ForeignAgentDefinition[]> {
	const out: ForeignAgentDefinition[] = [];
	for (const item of attached) {
		const manifest = readForeignPlugin(item.path);
		if (!manifest) continue;
		for (const agent of manifest.contributions.agents) {
			out.push({
				name: agent.id,
				description: agent.description,
				path: agent.path,
				pluginId: item.pluginId,
				pluginName: manifest.name,
			});
		}
	}
	return out;
}

/** 插件 commands/*.md 读出的斜杠命令。 */
export interface ForeignPromptCommand {
	name: string;
	prompt: string;
	description?: string;
	pluginId: string;
	pluginName: string;
}

/**
 * 剥掉 frontmatter，返回正文作为提示词。
 *
 * 外置生态的 slash command 就是"markdown 正文即提示词"，frontmatter 只放描述
 * 与参数提示，因此正文原样作为 prompt 即可。
 */
function stripFrontmatter(text: string): string {
	if (!text.startsWith("---")) return text.trim();
	const end = text.indexOf("\n---", 3);
	if (end < 0) return text.trim();
	return text.slice(end + 4).trim();
}

/**
 * 读已接入插件声明的提示词命令。
 *
 * 只读文件、不落库：命令正文可能很长，而且插件升级后应当立即反映最新内容。
 */
export async function foreignPromptCommands(
	attached: Array<{ pluginId: string; path: string; name: string }>,
): Promise<ForeignPromptCommand[]> {
	const out: ForeignPromptCommand[] = [];
	for (const item of attached) {
		const manifest = readForeignPlugin(item.path);
		if (!manifest) continue;
		for (const prompt of manifest.contributions.prompts) {
			try {
				const raw = await readFile(join(item.path, prompt.path), "utf8");
				const body = stripFrontmatter(raw);
				// 空正文的 command 没有意义，跳过而不是塞一条空提示词。
				if (!body) continue;
				out.push({
					name: prompt.id,
					prompt: body,
					description: prompt.description,
					pluginId: item.pluginId,
					pluginName: manifest.name,
				});
			} catch {
				logger.warn("Unreadable plugin prompt file", {
					pluginId: item.pluginId,
					path: prompt.path,
				});
			}
		}
	}
	return out;
}
