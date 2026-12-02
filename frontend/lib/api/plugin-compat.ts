/**
 * 外置插件（Claude Code / Codex / Devin）兼容接口客户端。
 */

import { request } from "./client";

export type ForeignHostFlavor = "claude" | "codex" | "devin";

export interface ForeignSkillContribution {
	id: string;
	path: string;
}

export interface ForeignHookContribution {
	id: string;
	event: string;
	matcher: string;
	timeoutSeconds: number;
}

export interface ForeignMcpContribution {
	id: string;
	transport: string;
	command?: string;
	args: string[];
	url?: string;
	env?: Record<string, string>;
}

export interface ForeignPromptContribution {
	id: string;
	path: string;
	description?: string;
	argumentHint?: string;
}

export interface ForeignAgentContribution {
	id: string;
	path: string;
	description?: string;
}

export interface ForeignPluginSummary {
	flavor: ForeignHostFlavor;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	repository?: string;
	diagnostics: string[];
	contributions: {
		skills: ForeignSkillContribution[];
		hooks: ForeignHookContribution[];
		mcpServers: ForeignMcpContribution[];
		prompts: ForeignPromptContribution[];
		agents: ForeignAgentContribution[];
	};
}

export interface ForeignPluginSyncResult {
	pluginId: string;
	created: number;
	updated: number;
	removed: number;
	diagnostics: string[];
}

/** 已接入的外置插件（三态：enabled=true / enabled=false / 不在列表里即未接入）。 */
export interface AttachedForeignPlugin {
	pluginId: string;
	path: string;
	name: string;
	version: string;
	flavor: ForeignHostFlavor;
	attachedAt: string;
	enabled: boolean;
}

/** 自动发现到的外置插件候选（宿主默认安装位置扫描结果）。 */
export interface DiscoveredForeignPlugin {
	/** 插件包根目录绝对路径（接入时直接用）。 */
	path: string;
	flavor: ForeignHostFlavor;
	name: string;
	version: string;
	description?: string;
	/** 该目录是否通过了适配器识别。 */
	compatible: boolean;
	/** 已接入时的稳定 id，未接入为 null。 */
	attachedPluginId: string | null;
	/** 已接入时的启停状态；未接入为 null。 */
	enabled: boolean | null;
	/** 贡献点数量概览（未识别时全 0）。 */
	counts: { skills: number; hooks: number; mcpServers: number; prompts: number; agents: number };
}

export const pluginCompatApi = {
	/** 自动扫描 Claude Code / Codex 默认安装位置，返回全部候选。 */
	listDiscovered: () =>
		request<{ plugins: DiscoveredForeignPlugin[] }>("/plugin-compat/discovered"),

	/** 判断一个目录是否是可适配的外置插件。 */
	scan: (path: string) =>
		request<
			| { compatible: false; reason: string }
			| { compatible: true; plugin: ForeignPluginSummary }
		>("/plugin-compat/scan", {
			method: "POST",
			body: JSON.stringify({ path }),
		}),

	/** 接入：同步 hook 并回报其余贡献点。 */
	attach: (path: string, pluginId: string) =>
		request<{ plugin: ForeignPluginSummary; sync: ForeignPluginSyncResult }>(
			"/plugin-compat/attach",
			{ method: "POST", body: JSON.stringify({ path, pluginId }) },
		),

	/** 断开：移除登记与该插件的 hook / MCP。 */
	detach: (pluginId: string) =>
		request<{
			pluginId: string;
			removed?: number;
			removedMcpServers?: number;
			completed: boolean;
			completedSteps?: string[];
			detail?: string;
		}>("/plugin-compat/detach", {
			method: "POST",
			body: JSON.stringify({ pluginId }),
		}),

	/** 已接入列表（含启停状态）。 */
	listAttached: () =>
		request<{ plugins: AttachedForeignPlugin[] }>("/plugin-compat/attached"),

	/** 启用 / 禁用：保留登记与配置，只切换运行时是否生效。 */
	setEnabled: (pluginId: string, enabled: boolean) =>
		request<{
			pluginId: string;
			enabled: boolean;
			hooks?: number;
			mcpServers?: number;
			removed?: number;
			removedMcpServers?: number;
		}>("/plugin-compat/enabled", {
			method: "POST",
			body: JSON.stringify({ pluginId, enabled }),
		}),
};

/** hook 行里与"来源"有关的字段。服务端会带回整行，这里只声明用到的部分。 */
export interface HookRow {
	id: string;
	projectId: string | null;
	event: string;
	matcher: string;
	type: "command" | "http";
	command?: string | null;
	url?: string | null;
	timeout: number;
	enabled: boolean;
	sortOrder: number;
	sourcePluginId?: string | null;
	sourcePluginVersion?: string | null;
	createdAt: string;
	updatedAt: string;
}

export const hooksApi = {
	list: (projectId?: string | null) =>
		request<HookRow[]>(`/hooks${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),
	listAll: () => request<HookRow[]>("/hooks/all"),
};

/** MCP server 的状态视图（服务端 `getServerStatuses()` 的投影）。 */
export interface McpServerStatus {
	id: string;
	name?: string;
	transport?: string;
	command?: string;
	args?: string[];
	url?: string;
	connected?: boolean;
	enabled?: boolean;
	loadingMode?: string;
	/** 插件提供时才有。 */
	sourcePluginId?: string | null;
}

export const mcpCompatApi = {
	listServers: () => request<{ servers: McpServerStatus[] }>("/mcp/servers"),
};

/** skill 列表项（项目级 + 全局合并后的视图）。 */
export interface SkillListEntry {
	name: string;
	description: string;
	location: string;
	files: string[];
	disabled: boolean;
	canUpdateFromUrl: boolean;
	/** 插件提供时才有。 */
	sourcePluginId?: string | null;
}

export const skillsCompatApi = {
	/**
	 * 设置页没有项目上下文，因此读全局技能（`/skills/global`）。
	 * `/skills` 要求 projectId 且必须是可访问的项目，在设置页拿不到。
	 */
	list: () => request<SkillListEntry[]>("/skills/global"),
};