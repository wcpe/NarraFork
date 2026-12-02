/**
 * 外置插件适配器：把 Claude Code / Codex / Devin 生态的插件目录转换成 NarraFork 清单。
 *
 * 这里只做"读目录 + 归一化"，不碰运行时：插件装进 NarraFork 之后，hook/skill/MCP
 * 仍然由既有的服务层执行（这样权限、密钥托管、生命周期都只有一套）。
 *
 * 三个生态的清单差异（实测于 privacy-guard / sdd-skills / mc-testkit）：
 *   - `.claude-plugin/plugin.json` 只有元信息，贡献点靠**目录约定**推断；
 *   - `.codex-plugin/plugin.json` 用相对路径字段（`skills` / `mcpServers` / `hooks`）；
 *   - `.devin-plugin/plugin.json` 直接把 `mcpServers` 内联成对象。
 * `hooks.json` 本身有两种形状：顶层直接是事件表，或包在 `{ hooks: {...} }` 里。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

export type HostFlavor = "claude" | "codex" | "devin";

/** 一份外置插件清单被识别到的结果，用于界面展示来源与诊断。 */
export interface ForeignPluginManifest {
	/** 命中的宿主生态目录名。 */
	flavor: HostFlavor;
	/** 原始清单文件绝对路径。 */
	manifestPath: string;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	repository?: string;
	/** 归一化后的贡献点，路径一律相对插件包根。 */
	contributions: ForeignContributions;
	/** 读取过程中发现的可疑项，交给界面提示，不阻断加载。 */
	diagnostics: string[];
}

export interface ForeignContributions {
	skills: Array<{ id: string; path: string }>;
	hooks: Array<{ id: string; event: string; matcher: string; command: string; timeoutSeconds: number }>;
	mcpServers: Array<{
		id: string;
		transport: string;
		command?: string;
		args: string[];
		url?: string;
		env?: Record<string, string>;
	}>;
	prompts: Array<{ id: string; path: string; description?: string; argumentHint?: string }>;
	agents: Array<{ id: string; path: string; description?: string }>;
}

/** 宿主生态目录，按优先级排列（claude 优先，因为它的信息最完整）。 */
const HOST_DIRS: Array<{ flavor: HostFlavor; dir: string }> = [
	{ flavor: "claude", dir: ".claude-plugin" },
	{ flavor: "codex", dir: ".codex-plugin" },
	{ flavor: "devin", dir: ".devin-plugin" },
];

function readJson(path: string): Record<string, unknown> | null {
	try {
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 把清单里的相对路径收敛到插件包内，拒绝逃逸（`../`）。
 * 外置插件是第三方代码，路径必须当作不可信输入处理。
 */
function insidePackage(packageRoot: string, value: string | undefined): string | null {
	const raw = value?.trim();
	if (!raw) return null;
	const target = resolve(packageRoot, raw);
	const rel = relative(packageRoot, target);
	if (rel.startsWith("..") || resolve(rel) === rel) return null;
	return target;
}

function relativePath(packageRoot: string, absolute: string): string {
	return relative(packageRoot, absolute).split("\\").join("/");
}

/** 目录下的 markdown 文件（不含 SKILL.md，用于 commands/ 与 agents/）。 */
function listMarkdown(dir: string): string[] {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
		return readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.sort();
	} catch {
		return [];
	}
}

/** 读取极简 frontmatter（只取单行标量，足够描述与参数提示）。 */
function readFrontmatter(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		const text = readFileSync(path, "utf8");
		if (!text.startsWith("---")) return out;
		const end = text.indexOf("\n---", 3);
		if (end < 0) return out;
		for (const line of text.slice(3, end).split(/\r?\n/)) {
			const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.+)$/.exec(line.trim());
			if (match) out[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
		}
	} catch {
		// 读不到就当没有 frontmatter，不影响其余字段。
	}
	return out;
}

/** 扫描 skills 目录，返回每个含 SKILL.md 的子目录。 */
function scanSkillDirs(dir: string, diagnostics: string[]): string[] {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
		const found: string[] = [];
		for (const name of readdirSync(dir).sort()) {
			const child = join(dir, name);
			try {
				if (!statSync(child).isDirectory()) continue;
			} catch {
				continue;
			}
			if (existsSync(join(child, "SKILL.md")) || existsSync(join(child, "SKILL.md.disabled")))
				found.push(child);
			else diagnostics.push(`skill 目录缺少 SKILL.md：${name}`);
		}
		return found;
	} catch {
		return [];
	}
}

/**
 * 归一化 hooks.json 的两种形状。
 *
 * - mc-testkit：`{ "hooks": { "PostToolUse": [...] } }`
 * - privacy-guard / sdd：`{ "PreToolUse": [...] }`
 */
function normalizeHooks(
	raw: unknown,
	diagnostics: string[],
): ForeignContributions["hooks"] {
	const table = (raw as { hooks?: unknown })?.hooks ?? raw;
	if (!table || typeof table !== "object" || Array.isArray(table)) return [];
	const out: ForeignContributions["hooks"] = [];
	for (const [event, entries] of Object.entries(table as Record<string, unknown>)) {
		if (!Array.isArray(entries)) {
			diagnostics.push(`hooks 事件 ${event} 不是数组，已跳过`);
			continue;
		}
		for (const entry of entries) {
			const record = entry as { matcher?: unknown; hooks?: unknown };
			const inner = Array.isArray(record.hooks) ? record.hooks : [];
			const matcher = asString(record.matcher) ?? "";
			for (const hook of inner) {
				const command = asString((hook as { command?: unknown })?.command);
				if (!command) {
					diagnostics.push(`hooks 事件 ${event} 有一条缺少 command，已跳过`);
					continue;
				}
				out.push({
					id: `${event}-${out.length + 1}`,
					event,
					matcher,
					command,
					timeoutSeconds: 30,
				});
			}
		}
	}
	return out;
}

/** 归一化 MCP 声明：路径字符串（读文件）或内联对象。 */
function normalizeMcpServers(
	packageRoot: string,
	value: unknown,
	diagnostics: string[],
): ForeignContributions["mcpServers"] {
	let source: unknown = value;
	if (typeof value === "string") {
		const file = insidePackage(packageRoot, value);
		if (!file) {
			diagnostics.push(`mcpServers 路径越界或不存在：${value}`);
			return [];
		}
		source = readJson(file)?.["mcpServers" as never] ?? readJson(file);
	}
	if (!source || typeof source !== "object" || Array.isArray(source)) return [];
	const out: ForeignContributions["mcpServers"] = [];
	for (const [name, entry] of Object.entries(source as Record<string, unknown>)) {
		const record = entry as {
			command?: unknown;
			args?: unknown;
			url?: unknown;
			env?: unknown;
			type?: unknown;
		};
		const command = asString(record?.command);
		const url = asString(record?.url);
		const transport = url ? (asString(record?.type) ?? "http") : "stdio";
		const args = Array.isArray(record?.args)
			? record.args.filter((arg): arg is string => typeof arg === "string")
			: [];
		const env =
			record?.env && typeof record.env === "object" && !Array.isArray(record.env)
				? Object.fromEntries(
						Object.entries(record.env as Record<string, unknown>).filter(
							(pair): pair is [string, string] => typeof pair[1] === "string",
						),
					)
				: undefined;
		if (!command && !url) {
			diagnostics.push(`MCP server ${name} 既没有 command 也没有 url，已跳过`);
			continue;
		}
		out.push({ id: name, transport, command, args, url, env });
	}
	return out;
}

/**
 * 识别并归一化一个外置插件目录。找不到任何宿主清单时返回 null。
 *
 * 这是无缓存的实际读取；对外统一走 {@link readForeignPlugin}。
 */
function readForeignPluginUncached(packageRoot: string): ForeignPluginManifest | null {
	const root = resolve(packageRoot);
	const diagnostics: string[] = [];

	let manifestPath: string | null = null;
	let flavor: HostFlavor | null = null;
	let raw: Record<string, unknown> | null = null;
	/**
	 * 三个生态的清单常常互补：`.claude-plugin` 只有元信息，而 MCP / hooks 的
	 * 声明只写在 `.codex-plugin` 或 `.devin-plugin` 里。因此逐个读入并按字段合并，
	 * 而不是"命中第一个就停"。
	 */
	const merged: Record<string, unknown> = {};
	for (const candidate of HOST_DIRS) {
		const path = join(root, candidate.dir, "plugin.json");
		if (!existsSync(path)) continue;
		const json = readJson(path);
		if (!json) {
			diagnostics.push(`无法解析清单：${candidate.dir}/plugin.json`);
			continue;
		}
		if (!flavor) {
			flavor = candidate.flavor;
			manifestPath = path;
		}
		for (const [key, value] of Object.entries(json)) {
			// 先到先得：claude 的元信息更完整，后面的生态只补它没有的字段。
			if (merged[key] === undefined && value !== undefined) merged[key] = value;
		}
	}
	if (flavor) raw = merged;
	// Claude 插件常常不带 plugin.json 而只靠目录约定，此时按目录推断。
	if (!raw) {
		const hasAnyDir =
			existsSync(join(root, "skills")) ||
			existsSync(join(root, "hooks")) ||
			existsSync(join(root, "mcp"));
		if (!hasAnyDir) return null;
		flavor = "claude";
		manifestPath = null;
		raw = {};
		diagnostics.push("未找到宿主清单，按目录约定推断贡献点");
	}

	const name = asString(raw.name) ?? basename(root);
	const contributions: ForeignContributions = {
		skills: [],
		hooks: [],
		mcpServers: [],
		prompts: [],
		agents: [],
	};

	// --- skills ---
	const skillsRoot =
		insidePackage(root, asString(raw.skills)) ?? join(root, "skills");
	for (const dir of scanSkillDirs(skillsRoot, diagnostics)) {
		contributions.skills.push({
			id: basename(dir),
			path: relativePath(root, dir),
		});
	}

	// --- hooks ---
	// 根目录的 `hooks.json` 与 `hooks/hooks.json` 常是同一逻辑的不同宿主表达
	// （前者 matcher 用 `^exec$` 这类正则，后者用裸工具名）。两者语义等价，
	// 优先取根目录：它的正则写法更能表达"哪些工具真的会触发"。
	const declaredHooks = insidePackage(root, asString(raw.hooks));
	const hooksRaw =
		readJson(join(root, "hooks.json")) ??
		(declaredHooks ? readJson(declaredHooks) : null) ??
		readJson(join(root, "hooks", "hooks.json"));
	if (hooksRaw) contributions.hooks = normalizeHooks(hooksRaw, diagnostics);

	// --- mcp ---
	const mcpValue =
		raw.mcpServers ??
		(existsSync(join(root, "mcp.json")) ? join(root, "mcp.json") : undefined);
	if (mcpValue) contributions.mcpServers = normalizeMcpServers(root, mcpValue, diagnostics);

	// --- prompts（commands/*.md） ---
	for (const file of listMarkdown(join(root, "commands"))) {
		const path = join(root, "commands", file);
		const meta = readFrontmatter(path);
		contributions.prompts.push({
			id: basename(file, ".md"),
			path: `commands/${file}`,
			description: meta.description,
			argumentHint: meta["argument-hint"],
		});
	}

	// --- agents（agents/*.md） ---
	for (const file of listMarkdown(join(root, "agents"))) {
		const path = join(root, "agents", file);
		const meta = readFrontmatter(path);
		contributions.agents.push({
			id: asString(meta.name) ?? basename(file, ".md"),
			path: `agents/${file}`,
			description: meta.description,
		});
	}

	return {
		flavor: flavor ?? "claude",
		manifestPath: manifestPath ?? join(root, "plugin.json"),
		name,
		version: asString(raw.version) ?? "0.0.0",
		description: asString(raw.description),
		author: asString((raw.author as { name?: unknown })?.name),
		homepage: asString(raw.homepage),
		repository: asString(raw.repository),
		contributions,
		diagnostics,
	};
}
// ---------------------------------------------------------------------------
// 读取缓存
// ---------------------------------------------------------------------------

/**
 * 清单读取缓存。
 *
 * 为什么需要：`readForeignPlugin` 全程同步 IO（exists/stat/readdir/readFile），
 * 单个插件实测约 34ms，而调用方在**请求路径**上（斜杠菜单、技能列表、发现列表），
 * 每开一次菜单就把已接入插件全部重读一遍。几十毫秒一次的同步 IO 会直接堵住事件循环。
 *
 * 失效策略用"目录指纹"而不是时间：插件升级、被删、被换成另一个版本，
 * 都存在 mtime/ctime/ino 的变化，而单纯的固定 TTL 会让"刚装上就打开页面"看到旧结果。
 * 指纹本身只是一次 stat，比重新解析整棵目录便宜得多。
 */
interface CacheEntry {
	fingerprint: string;
	manifest: ForeignPluginManifest | null;
}

const manifestCache = new Map<string, CacheEntry>();

/**
 * 目录指纹：路径 + 目录自身 + 会被读取的关键子项。
 *
 * 只 stat 根目录是不够的——改写 `.claude-plugin/plugin.json`（版本升级的典型形态）
 * 不会改变**父目录**的 mtime，缓存就会一直返回旧版本。因此把清单文件与贡献点
 * 目录也纳入指纹：它们变一次就重读一次，代价仍是几次 stat。
 */
function fingerprintOf(root: string): string {
	const parts: string[] = [root];
	const track = (target: string) => {
		try {
			const stat = statSync(target);
			parts.push(`${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`);
		} catch {
			parts.push("missing");
		}
	};
	// 根目录本身：新增/删除顶层目录（如刚装上 skills/）会改变它。
	track(root);
	for (const host of HOST_DIRS) {
		// 清单文件与它所在的宿主目录都要跟：改写文件不改父目录 mtime。
		track(join(root, host.dir, "plugin.json"));
		track(join(root, host.dir));
	}
	for (const dir of ["skills", "hooks", "mcp", "commands", "agents"]) track(join(root, dir));
	return parts.join("\u0000");
}

/**
 * 带缓存的清单读取。
 *
 * 返回的对象是**共享引用**：调用方只读它构造响应，不得就地修改。
 */
export function readForeignPlugin(packageRoot: string): ForeignPluginManifest | null {
	const root = resolve(packageRoot);
	const fingerprint = fingerprintOf(root);
	const cached = manifestCache.get(root);
	if (cached && cached.fingerprint === fingerprint) return cached.manifest;

	const manifest = readForeignPluginUncached(root);
	manifestCache.set(root, { fingerprint, manifest });
	return manifest;
}

/** 清空缓存（插件接入/断开后调用，避免拿到旧诊断信息）。 */
export function clearForeignPluginCache(): void {
	manifestCache.clear();
}
