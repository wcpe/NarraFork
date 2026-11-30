/**
 * turn-progress-phrase.ts —— 把「这一轮已经用过的工具」压成一句阶段小结。
 *
 * 为什么不是每步都问模型：一次对话动辄几十上百次工具调用，逐步调用摘要模型会
 * 把成本和延迟都翻倍，而读者要的只是「它现在大概在干什么」。所以这里**完全本地**
 * 用工具名和输入推导，零模型调用、零 token。
 *
 * 为什么是「阶段」而不是「最后一步」：只报最后一个工具（"Running rg"）在长轮里
 * 会疯狂抖动，读起来毫无意义。这里按**最近若干步的主导动作**给出一句小结，
 * 并用 `qualifier` 保留「在哪个文件/目录上」这种真正有信息量的部分。
 */

/** 一句进度：主动作 + 可选的对象。 */
export type TurnProgressPhrase = {
	/** 已本地化的一句话，直接显示。 */
	text: string;
	/** 由哪些工具类别主导，调用方可用于选图标/颜色。 */
	dominant: ToolPhase;
};

/** 进度阶段。刻意比 ToolCategory 粗：读者关心的是"在做什么事"，不是具体工具。 */
export type ToolPhase =
	| "exploring"
	| "reading"
	| "searching"
	| "editing"
	| "running"
	| "testing"
	| "researching"
	| "delegating"
	| "asking"
	| "planning"
	| "other";

/** 一次工具调用里用于推导短语的最小信息。 */
export type ProgressToolSample = {
	toolName: string;
	/** 工具输入；只读其中的路径/命令等少量字段。 */
	input?: unknown;
};

/**
 * 判定窗口：只看最近这么多次工具调用。
 *
 * 太大 → 前半段的工作会污染"现在在干什么"；太小 → 一句 Bash 就翻转结论，抖动。
 * 6 大约是「一个阶段」的量级（读几个文件、连跑几条命令）。
 */
const PHASE_WINDOW = 6;

/** 路径最长显示多少字符；超出取尾部（尾部才是文件名）。 */
const PATH_MAX_CHARS = 42;

const READ_TOOLS = new Set(["Read", "read_file"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob", "grep", "glob", "find_files"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "StructSed", "str_replace", "apply_patch"]);
const BASH_TOOLS = new Set(["Bash", "Terminal"]);
const DELEGATE_TOOLS = new Set(["Agent", "Task", "TeamStatus", "Send"]);
const ASK_TOOLS = new Set(["AskUserQuestion", "Question"]);
const PLAN_TOOLS = new Set(["EnterPlanMode", "ExitPlanMode", "OutlineEdit"]);
const RESEARCH_TOOLS = new Set(["WebSearch", "WebFetch"]);

/** 命令看起来像在跑测试/构建吗。 */
function looksLikeTestCommand(command: string): boolean {
	return /(?:^|[\s&|;])(?:bun|npm|pnpm|yarn|npx|jest|vitest|pytest|cargo|go|mvn|gradle|make)\b.*(?:test|spec|check|lint|build|tsc)/i.test(
		command,
	);
}

function readStringField(input: unknown, ...keys: string[]): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const record = input as Record<string, unknown>;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/** 缩短路径：只保留尾部，前缀用省略号，避免一句话被长路径吃掉。 */
function shortenPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	if (normalized.length <= PATH_MAX_CHARS) return normalized;
	return `…${normalized.slice(-(PATH_MAX_CHARS - 1))}`;
}

/** 单个工具 → 阶段 + 它操作的对象（若有）。 */
function classifySample(sample: ProgressToolSample): {
	phase: ToolPhase;
	subject?: string;
} {
	const name = sample.toolName;
	if (EDIT_TOOLS.has(name)) {
		const path = readStringField(sample.input, "file_path", "path");
		return { phase: "editing", subject: path ? shortenPath(path) : undefined };
	}
	if (READ_TOOLS.has(name)) {
		const path = readStringField(sample.input, "file_path", "path");
		return { phase: "reading", subject: path ? shortenPath(path) : undefined };
	}
	if (SEARCH_TOOLS.has(name)) {
		const pattern = readStringField(sample.input, "pattern", "query");
		return { phase: "searching", subject: pattern ? `"${pattern}"` : undefined };
	}
	if (BASH_TOOLS.has(name)) {
		const command = readStringField(sample.input, "command");
		if (command && looksLikeTestCommand(command)) {
			return { phase: "testing" };
		}
		return { phase: "running" };
	}
	if (RESEARCH_TOOLS.has(name)) return { phase: "researching" };
	if (DELEGATE_TOOLS.has(name)) return { phase: "delegating" };
	if (ASK_TOOLS.has(name)) return { phase: "asking" };
	if (PLAN_TOOLS.has(name)) return { phase: "planning" };
	return { phase: "other" };
}

/**
 * 生成一句进度小结。样本按**时间正序**传入（最后一项是最新调用）。
 *
 * 返回 undefined 表示「没有可说的」：还没用工具（比如刚在思考），此时调用方
 * 应该显示原来的状态标签，而不是编一句"正在工作"。
 */
export function describeTurnProgress(
	samples: readonly ProgressToolSample[],
	translate: (key: string, values?: Record<string, unknown>) => string,
): TurnProgressPhrase | undefined {
	if (samples.length === 0) return undefined;
	const window = samples.slice(-PHASE_WINDOW);

	// 数每个阶段出现几次。窗口内的主导阶段 = 现在大体在做什么。
	const counts = new Map<ToolPhase, number>();
	const lastSubjectOf = new Map<ToolPhase, string>();
	let lastPhase: ToolPhase = "other";
	let lastSubject: string | undefined;
	for (const sample of window) {
		const { phase, subject } = classifySample(sample);
		counts.set(phase, (counts.get(phase) ?? 0) + 1);
		if (subject !== undefined) lastSubjectOf.set(phase, subject);
		lastPhase = phase;
		lastSubject = subject;
	}

	let dominant: ToolPhase = lastPhase;
	let best = 0;
	for (const [phase, count] of counts) {
		// 同票时偏向最新发生的阶段：读者问的是"现在"。
		if (count > best || (count === best && phase === lastPhase)) {
			dominant = phase;
			best = count;
		}
	}

	// 对象取「主导阶段里最近一次」的对象；主导阶段没有对象就退回最后一次的。
	const subject = lastSubjectOf.get(dominant) ?? lastSubject;
	const key = `turnProgress.${dominant}`;
	const text = subject ? translate(`${key}With`, { subject }) : translate(key);
	return { text, dominant };
}
