/**
 * 随会话创建的 MCP server。
 *
 * 背景：NarraFork 的 MCP server 原本是**实例级设置**（`settings.mcpServers`）。
 * 而 ACP 这类编辑器客户端会在 `session/new` 里声明"这个会话要用哪些 MCP server"，
 * 语义是**会话级**的。两者对不上，于是编辑器声明的 server 只能被丢弃。
 *
 * 这里的做法：把声明的 server 写进实例设置（不写会话就无从启动），
 * 再在会话的 `enabledTools` 里放一个 `mcp-server:<id>` 标记。
 * 有了这个标记，加载逻辑只对该会话启用它——其它会话看不到。
 *
 * 为什么不复制一份私有配置：MCP server 是**进程**，同一份声明复用同一个配置条目
 * 才能共享连接与密钥托管；按会话复制会让同一台机器上跑起多份同名进程。
 */

import { logger } from "../lib/logger";
import { saveSettings, settings } from "../lib/settings";
import type { McpServerConfig } from "../lib/settings/types";
import { mcpServerMarker } from "./tool-load-markers";

/** 一个随会话声明的 MCP server（与创建接口的入参同形）。 */
export interface DeclaredMcpServer {
	name: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
}

/**
 * 会话私有 server 的 id 前缀。
 *
 * 手工配置的 id 是 8 位 nanoid，不会以 `session.` 开头，因此前缀既避免了撞号，
 * 也让"这条是编辑器会话带进来的"在任何界面上都一眼可辨。
 */
const SESSION_MCP_PREFIX = "session.";

/** 由声明算出稳定 id：同一会话里同名 server 重复声明不会生成两条。 */
function sessionMcpId(name: string): string {
	// 只保留安全字符，避免名字里的空白/符号进入 id 后影响解析。
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${SESSION_MCP_PREFIX}${slug || "mcp"}`;
}

/** 声明 → 设置条目。 */
function toConfig(server: DeclaredMcpServer): McpServerConfig | null {
	const id = sessionMcpId(server.name);
	if (server.command) {
		return {
			id,
			name: server.name,
			transport: "stdio",
			command: server.command,
			...(server.args && server.args.length > 0 ? { args: server.args } : {}),
			...(server.env ? { env: server.env } : {}),
			...(server.cwd ? { cwd: server.cwd } : {}),
			// 会话声明即"这个会话要用它"，因此按需加载且启用。
			mode: "auto",
			enabled: true,
		};
	}
	if (server.url) {
		return {
			id,
			name: server.name,
			transport: server.url.startsWith("http") ? "streamable-http" : "sse",
			url: server.url,
			...(server.headers ? { headers: server.headers } : {}),
			mode: "auto",
			enabled: true,
		};
	}
	// 校验层已经拦过，这里只是把"不可能"写清楚。
	return null;
}

/**
 * 把会话声明的 MCP server 落进实例设置，返回该会话应当启用的标记列表。
 *
 * 幂等：同 id 覆盖（编辑器改了命令会生效），其它 server 原样保留。
 */
export function bindSessionMcpServers(declared: DeclaredMcpServer[]): string[] {
	if (declared.length === 0) return [];

	const existing: McpServerConfig[] = Array.isArray(settings.mcpServers)
		? settings.mcpServers
		: [];

	const added: McpServerConfig[] = [];
	for (const server of declared) {
		const config = toConfig(server);
		if (config) added.push(config);
	}
	if (added.length === 0) return [];

	const addedIds = new Set(added.map((server) => server.id));
	// 同名覆盖：同一名字的旧条目被新声明替换，其它条目不动。
	const kept = existing.filter((server) => !addedIds.has(server.id));
	settings.mcpServers = [...kept, ...added];
	saveSettings(settings);

	logger.info("Bound session MCP servers", {
		count: added.length,
		ids: added.map((server) => server.id).join(","),
	});

	// 标记让加载逻辑只对本会话启用这些 server。
	return added.map((server) => mcpServerMarker(server.id));
}