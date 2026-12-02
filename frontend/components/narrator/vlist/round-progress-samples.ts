/**
 * round-progress-samples.ts —— 从「被折的过程元素」推导进度样本。纯函数，零 DOM。
 *
 * 为什么需要这层适配：`describeTurnProgress` 要的是 `{ toolName, input }`，
 * 而那正是 adapter 产出的 `tool-call` 元素 data 的形状。折叠层手上只有
 * `ElementSpec[]`，所以在这里做一次窄投影。
 *
 * 为什么不复用 WS 那条 `readProgressToolSamples`：那条读的是**当前这一轮**的
 * 工具流快照，只在状态栏可见时有值；而折叠条要的是**这一轮**的样本，且要在
 * 历史轮里也成立（读者点开一个十分钟前的进行中轮，头部也该说得对）。元素
 * 自带 `toolName` / `inputJson`，从它们推导是唯一不依赖运行时状态的做法。
 *
 * 注意只取**尾部**样本：`describeTurnProgress` 内部会按 `PHASE_WINDOW` 再截
 * 一次，这里把全部工具都交出去即可 —— 它自己决定窗口。
 */

import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import type { ProgressToolSample } from "../interaction/turn-progress-phrase";

/**
 * 这些 kind 的工具名不在 data 上，但它们是同一段「工具流」的一部分。
 * 折叠层要给阶段短语一个完整的动作序列，否则「读了一堆文件然后开始写」这种
 * 最常见的形状会丢掉前半段。
 */
const TOOL_NAME_BY_KIND: Record<string, string> = {
	"tool-call": "",
	"tool-call-group": "",
	"communication-bubble": "Send",
	"subagent-card": "Agent",
	"web-search": "WebSearch",
	"ask-user-question": "AskUserQuestion",
};

/**
 * 把一段元素投影成进度样本（按原顺序，最后一项是最新动作）。
 *
 * 只认得出工具名的元素；`markdown` / `reasoning` / `turn-usage` 等不是动作，
 * 跳过。`inputJson` 可能因截断而缺字段 —— 那只会让 subject 变粗（"正在读文件"
 * 而不是"正在读 xxx"），不会让短语消失。
 */
export function toProgressSamples(specs: readonly unknown[]): ProgressToolSample[] {
	const out: ProgressToolSample[] = [];
	for (const raw of specs) {
		const spec = raw as ElementSpec | null | undefined;
		if (!spec || typeof spec !== "object") continue;
		const kind = spec.kind;
		if (typeof kind !== "string") continue;

		const data = spec.data as { toolName?: unknown; inputJson?: unknown } | null | undefined;
		const fromData = data && typeof data === "object" ? data.toolName : undefined;
		const toolName =
			typeof fromData === "string" && fromData
				? fromData
				: Object.hasOwn(TOOL_NAME_BY_KIND, kind)
					? TOOL_NAME_BY_KIND[kind]
					: undefined;
		// 空字符串是「这个 kind 没有固定工具名，也不带 toolName」，直接跳过。
		if (!toolName) continue;

		const input =
			data && typeof data === "object" && data.inputJson !== undefined
				? data.inputJson
				: undefined;
		out.push(input === undefined ? { toolName } : { toolName, input });
	}
	return out;
}
