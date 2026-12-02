/**
 * 外置插件扫描的协议与纯逻辑。
 *
 * 单独一个文件是为了让 worker 入口和主线程客户端共用同一份实现与类型，
 * 也让扫描逻辑可以脱离 worker 直接测试。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readForeignPlugin } from "../plugin-foreign-adapter";

/** 一个被发现的外置插件候选（与主线程共享的形状）。 */
export interface DiscoveredForeignPlugin {
	path: string;
	flavor: "claude" | "codex";
	name: string;
	version: string;
	description?: string;
	compatible: boolean;
	attachedPluginId: string | null;
	enabled: boolean | null;
	counts: { skills: number; hooks: number; mcpServers: number; prompts: number; agents: number };
}

/** 主线程发给 worker 的请求。 */
export interface ScanRequestMessage {
	type: "scan";
	requestId: string;
	/** 已接入插件的 path → 状态，由主线程查登记后传入（worker 不碰数据库/登记文件）。 */
	attached: Array<{ path: string; pluginId: string; enabled: boolean }>;
}

export type ScanInbound = ScanRequestMessage;

export interface ScanResultMessage {
	type: "result";
	requestId: string;
	plugins: DiscoveredForeignPlugin[];
}

export interface ScanErrorMessage {
	type: "error";
	requestId: string;
	message: string;
}

interface ClaudeInstalledEntry {
	installPath?: string;
	version?: string;
	scope?: string;
}

/** 读 Claude Code 的 `installed_plugins.json`（version 2 格式）。 */
function discoverClaudePlugins(): Array<{ path: string; flavor: "claude" }> {
	const registryPath = join(homedir(), ".claude", "plugins", "installed_plugins.json");
	const out: Array<{ path: string; flavor: "claude" }> = [];
	const seen = new Set<string>();
	try {
		if (!existsSync(registryPath)) return out;
		const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as {
			plugins?: Record<string, ClaudeInstalledEntry[]>;
		};
		if (!parsed || typeof parsed.plugins !== "object" || !parsed.plugins) return out;
		for (const entries of Object.values(parsed.plugins)) {
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				const installPath = typeof entry?.installPath === "string" ? entry.installPath.trim() : "";
				if (!installPath || seen.has(installPath)) continue;
				if (!existsSync(installPath)) continue;
				seen.add(installPath);
				out.push({ path: installPath, flavor: "claude" });
			}
		}
	} catch {
		// 登记文件损坏时跳过 Claude 一侧，不影响 Codex。
	}
	return out;
}

function listSubdirs(dir: string): string[] {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
		return readdirSync(dir)
			.map((name) => join(dir, name))
			.filter((child) => {
				try {
					return statSync(child).isDirectory();
				} catch {
					return false;
				}
			})
			.sort();
	} catch {
		return [];
	}
}

/** 扫 Codex 的 `~/.codex/plugins/cache/<source>/<name>/<version>/`。 */
function discoverCodexPlugins(): Array<{ path: string; flavor: "codex" }> {
	const cacheRoot = join(homedir(), ".codex", "plugins", "cache");
	const out: Array<{ path: string; flavor: "codex" }> = [];
	for (const sourceDir of listSubdirs(cacheRoot)) {
		for (const nameDir of listSubdirs(sourceDir)) {
			const versions = listSubdirs(nameDir).filter((dir) => !dir.includes("plugin-install-"));
			if (versions.length === 0) continue;
			const latest = versions.sort().at(-1);
			if (latest) out.push({ path: latest, flavor: "codex" });
		}
	}
	return out;
}

/**
 * 真正的扫描实现。
 *
 * 这段全程同步 IO，正是它必须跑在 worker 里的原因：本机实测约 1.3 秒，
 * 放在主线程会把 HTTP、WebSocket 与所有会话一起冻住。
 *
 * `attached` 由主线程传入，worker 因此不需要读任何登记文件或数据库。
 */
export function scanForeignPlugins(
	attached: Array<{ path: string; pluginId: string; enabled: boolean }>,
): DiscoveredForeignPlugin[] {
	const candidates = [...discoverClaudePlugins(), ...discoverCodexPlugins()];
	const attachedByPath = new Map(attached.map((item) => [resolve(item.path), item]));

	const out: DiscoveredForeignPlugin[] = [];
	const seenPaths = new Set<string>();
	for (const candidate of candidates) {
		const key = resolve(candidate.path);
		if (seenPaths.has(key)) continue;
		seenPaths.add(key);

		const manifest = readForeignPlugin(candidate.path);
		const attachedEntry = attachedByPath.get(key);
		if (!manifest) {
			out.push({
				path: candidate.path,
				flavor: candidate.flavor,
				name: candidate.path.split(/[\\/]/).filter(Boolean).at(-2) ?? candidate.path,
				version: "0.0.0",
				compatible: false,
				attachedPluginId: null,
				enabled: null,
				counts: { skills: 0, hooks: 0, mcpServers: 0, prompts: 0, agents: 0 },
			});
			continue;
		}
		out.push({
			path: candidate.path,
			flavor: candidate.flavor,
			name: manifest.name,
			version: manifest.version,
			description: manifest.description,
			compatible: true,
			attachedPluginId: attachedEntry?.pluginId ?? null,
			enabled: attachedEntry?.enabled ?? null,
			counts: {
				skills: manifest.contributions.skills.length,
				hooks: manifest.contributions.hooks.length,
				mcpServers: manifest.contributions.mcpServers.length,
				prompts: manifest.contributions.prompts.length,
				agents: manifest.contributions.agents.length,
			},
		});
	}
	return out;
}