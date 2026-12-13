/**
 * round-group.ts — 「一轮」的切分与折叠计划。纯函数，零 DOM，可进 PURE_PATH_FILES。
 *
 * 三个职责，都只依赖元素 spec 序列：
 *   1. {@link splitRoundSegments} 把列表切成轮（与后端 `/rounds` 判据逐条对应）；
 *   2. {@link planRoundFold} 决定某一轮折不折、折哪一段；
 *   3. {@link splitChunkSpans} + {@link planChunkFold} 把「连续过程元素串」切成
 *      视觉上的 chunk 并决定其形态 —— **视觉折叠走这一条**，不再认「最终回复」。
 *
 * ⚠️ 1/2 服务于「轮」这个语义维度（导航轨的「第 N 轮」、后端轮次索引对齐），
 * 3 服务于「块」这个视觉维度。一个用户回合可以包含多个 chunk（工具 → 正文 →
 * 工具），两者不可互相替代，也不可合并。
 *
 * 为什么放在这里而不是 adapter 内部：导航轨与折叠必须用**同一份**切点，
 * 否则轨道上的「第 3 轮」和折叠出的那个 pill 会指向不同内容。Vantaloom 那边
 * 就因为两处各写一份切点漂移过。
 *
 * ⚠️ 与后端 `GET /api/narrators/:id/rounds` 的对应关系（改一处必须改另一处）：
 *   - `role === "user"`
 *   - `origin` 是 null / "user"（排除自动续跑、review 启动等系统代发）
 *   - 不是压缩点
 * 详见 `@shared/narrator-rounds`。
 */

import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";

/** 一轮在 spec 序列里的位置。 */
export type RoundSegment = {
	/** 轮首用户气泡在序列里的下标。 */
	startIndex: number;
	/** 序列里最后一个元素的**后一位**（不含）。 */
	endIndex: number;
	/** 该轮最后一条 assistant 回复的下标；-1 = 还没回复 / 没有文本回复。 */
	finalReplyIndex: number;
	/** 该轮的序号（0 起，只对本序列内计数）。 */
	roundIndex: number;
};

/** 切轮时用到的用户气泡 data 子集。 */
type UserBubbleData = {
	role?: unknown;
	origin?: unknown;
	bodyFormat?: unknown;
};

/**
 * 该元素是不是「一轮的开始」（用户消息）。
 *
 * ⚠️ `origin` 判据要**区分会话类型**，这是曾经漏掉的一处：
 *   - 主会话：只认 `null`（本列引入前的老数据）/ `"user"`。自动续跑与 review 启动
 *     是 `origin="system"`，它们是同一轮里的动作，不是新的一轮 —— 不排除就会把一轮
 *     切成几十轮。
 *   - **子代理会话**：它的「用户」消息就是父代理派发的任务，`origin="assistant"`
 *     （实测：子代理的 user 消息 100% 是这个来源）。若沿用主会话的判据，子代理
 *     永远切不出轮，整轮折叠在子代理里完全不工作。
 *
 * 所以接受 `assistant` 只对子代理成立：由调用方通过 `isSubagent` 声明会话类型，
 * 而不是靠猜 —— 主会话里 `origin="assistant"`（ForkNarrator / 群聊注入）确实不该
 * 单独成轮。
 */
export function isRoundStartSpec(spec: ElementSpec, options?: { isSubagent?: boolean }): boolean {
	// 子代理的轮首**不是**用户气泡：`segment-adapter` 把父代理派发任务那条 user
	// 消息刻意画成注入卡或低对比度来源卡（画成用户气泡会让作者归属含糊），而它的
	// 最终形态取决于 origin、有没有结构化 injection 块与投影策略 —— 靠 `kind` 反推
	// 必然漏。所以 adapter 在产生 spec 时就写好答案（`roundStart`），这里优先读它。
	//
	// 实测走过两轮弯路：只看 `message-bubble` → 子代理永远切不出轮；再补
	// `system-text`+`origin_notice` → 只覆盖了老式 Send 行，新式结构化注入仍漏。
	if (options?.isSubagent === true) {
		const marked = spec.data as { roundStart?: unknown } | null | undefined;
		if (marked && typeof marked === "object" && marked.roundStart === true) return true;
	}
	if (spec.kind !== "message-bubble") return false;
	const data = spec.data as UserBubbleData | null | undefined;
	if (!data || typeof data !== "object") return false;
	if (data.role !== "user") return false;
	const origin = data.origin;
	if (origin === null || origin === undefined || origin === "user") return true;
	if (options?.isSubagent === true && origin === "assistant") return true;
	return false;
}

/**
 * 该元素算不算「这一轮的最终回复」。
 *
 * 只认 markdown（assistant 正文）。tool-call / activity-trace / reasoning 等
 * 都是过程内容。**不收 `turn-usage` / `system-simple`**：它们常常排在一轮末尾。
 *
 * ⚠️ **仍在流式中的正文不算最终回复**。它和最终回复是同一个 kind（`markdown`），
 * 只差 `opts.streamingContent`；而「这一轮收尾了没有」恰恰是这个区别。
 *
 * ⚠️⚠️ **本判据只服务于「轮」的切分**（{@link splitRoundSegments} 的
 * `finalReplyIndex`），**不再参与任何折叠决策**。
 *
 * 这是 chunk 重构的关键一条：过去视觉折叠也用它，而 agent 在工具之间说一句
 * 「我来看一下」就会落地一条非流式 markdown，于是它成了「最终回复」→ 整轮被判
 * 已完成 → 窗口塌陷、工具裸奔散开；下一个工具到达又重新开窗。读者看到的就是
 * 「反复收纳进去又脱离」。折叠现在只看「连续过程元素串」（{@link planChunkFold}），
 * 完全不问谁是最终回复。
 */
export function isFinalReplySpec(spec: ElementSpec): boolean {
	if (spec.kind !== "markdown") return false;
	// 流式中的正文是「正在说的话」，不是「说完了的结论」。
	if (spec.opts?.streamingContent === true) return false;
	return true;
}

/**
 * 把元素序列切成轮。
 *
 * 第一个轮首之前的元素（会话开头的 system 卡、fork 说明等）不属于任何轮，
 * 直接跳过——它们不该出现在导航轨上，也不该被任何 pill 吞掉。
 */
export function splitRoundSegments(
	specs: readonly ElementSpec[],
	options?: { isSubagent?: boolean },
): RoundSegment[] {
	const starts: number[] = [];
	for (let i = 0; i < specs.length; i++) {
		if (isRoundStartSpec(specs[i]!, options)) starts.push(i);
	}
	const out: RoundSegment[] = [];
	for (let n = 0; n < starts.length; n++) {
		const startIndex = starts[n]!;
		const endIndex = n + 1 < starts.length ? starts[n + 1]! : specs.length;
		// 该轮最后一条 assistant 正文，但要严格在轮首之后（轮首自己是 user 气泡）。
		let finalReplyIndex = -1;
		for (let i = endIndex - 1; i > startIndex; i--) {
			if (isFinalReplySpec(specs[i]!)) {
				finalReplyIndex = i;
				break;
			}
		}
		out.push({ startIndex, endIndex, finalReplyIndex, roundIndex: n });
	}
	return out;
}

/**
 * 本轮还没跑完（读起来是在进行中）。
 *
 * 判据只用 spec 上已有的、只看呈现的信号：末尾存在流式中的正文，或仍处于
 * 活跃态的卡片。**不看「有没有最终回复」**——那是 {@link planRoundFold} 的事，
 * 这里回答的是「读者此刻是不是正看着它工作」。
 */
export function isRoundLive(
	specs: readonly ElementSpec[],
	segment: RoundSegment,
	isLiveSpec: (spec: ElementSpec) => boolean,
): boolean {
	for (let i = segment.startIndex; i < segment.endIndex; i++) {
		if (isLiveSpec(specs[i]!)) return true;
	}
	return false;
}

/** 折叠段至少要藏住几个元素才值得折（1 = 有东西藏就折）。 */
export const ROUND_FOLD_MIN = 1;

/**
 * 折叠条的形态。
 *
 *   - `done`：已结束的块。头部报「已处理 2m 14s · 12.3k token」。
 *   - `live`：仍在进行的块。头部报「正在处理 17m 6s · 当前动作」。
 *
 * 两者共用同一个元素种类与同一套渲染路径，且**收起态高度完全相同**（一行常量），
 * 只在标题文案与展开后的窗口高度上不同。这正是块在两种形态间结算时不抖的原因。
 */
export type RoundFoldMode = "done" | "live";

/**
 * 决定这一**轮**折不折、折哪一段。返回 null = 整轮内联。
 *
 * ⚠️ 视觉折叠已经不再走这条路 —— chunk 式呈现用 {@link planChunkFold}。本函数
 * 只剩「轮」这个语义维度上的用途（与导航轨、后端轮次索引对齐），因为它的边界
 * 依赖「最终回复」，而「最终回复」恰恰是 chunk 方案刻意不看的东西。
 *
 * 不折的三种情况：
 *   1. **没有最终回复，且这一轮还在最后** —— 还在跑 / 出错中断。折叠一个没有
 *      结论的轮，读者点开只能看到半截过程。
 *   2. **有活跃元素** —— 正看着它工作的时候折起来是反读者的。
 *   3. **折叠段太短** —— `finalReplyIndex` 紧贴轮首（`<= startIndex + 1`），
 *      折了也只是把一行换成一行。
 *
 * 折叠区间是 `[startIndex + 1, finalReplyIndex)`：轮首用户气泡与最终回复
 * 都留在外面，于是一轮读起来是「我提的问题 → 已处理 pill → 它的结论」。
 *
 * 例外：一轮**没有文本回复但后面已经开始了新一轮**时（`hasNextRound`），它事实上
 * 已经结束 —— 此时折整个 `[startIndex + 1, endIndex)`，把这一轮的工具过程全部收进
 * 折叠条。否则这类轮两头落空（done 要最终回复、live 要活跃元素），工具卡会裸着铺
 * 在时间轴上，读者看到的是「一个窗口吞掉所有工具」。
 */
export function planRoundFold(
	specs: readonly ElementSpec[],
	segment: RoundSegment,
	options?: {
		/** 读者手动展开了这一轮。 */
		expanded?: boolean;
		/** 单功能开关（设置里可关）。 */
		enabled?: boolean;
		isLiveSpec?: (spec: ElementSpec) => boolean;
		/** 这一轮之后是否已经开始了新的一轮（用来判定「无文本回复的轮已结束」）。 */
		hasNextRound?: boolean;
	},
): { foldFrom: number; foldTo: number } | null {
	if (options?.enabled === false) return null;
	// 折叠与渲染档位无关：它现在是独立开关（`narrafork_round_folding`），任意
	// 档位都能开/关。曾经把「不折」绑在最高档上，结果是 L5 想折没得折、L1 想展开
	// 又得切档位 —— 「想不想看已完成轮的过程」和「每行要多少细节」是两个问题。
	if (options?.expanded) return null;

	const finalReplyIndex = segment.finalReplyIndex;
	if (finalReplyIndex >= 0) {
		// 规则 3：折叠段太短。
		const foldFrom = segment.startIndex + 1;
		const foldTo = finalReplyIndex;
		if (foldTo - foldFrom < ROUND_FOLD_MIN) return null;
		// 规则 2：有活跃元素（调用方没给谓词就按「没有活跃元素」处理）。
		if (options?.isLiveSpec && isRoundLive(specs, segment, options.isLiveSpec)) return null;
		return { foldFrom, foldTo };
	}

	// 没有文本回复，且这一轮就是最后一轮 → 它还在跑（或出错中断），不折。
	if (options?.hasNextRound !== true) return null;
	// 没有文本回复但后面已有新一轮：这一轮事实上已结束，收全部过程元素。
	// 有活跃元素时仍不折 —— 那种情况多半是出错中断，把残骸折起来只会藏起错误。
	const foldFrom = segment.startIndex + 1;
	const foldTo = segment.endIndex;
	if (foldTo - foldFrom < ROUND_FOLD_MIN) return null;
	if (options?.isLiveSpec && isRoundLive(specs, segment, options.isLiveSpec)) return null;
	return { foldFrom, foldTo };
}

/** 一轮的时长（毫秒），由两端元素的时间求差。缺任一端 / 非递增 → undefined。 */
export function roundSpanMs(
	specs: readonly ElementSpec[],
	segment: RoundSegment,
	readTime: (spec: ElementSpec) => number | undefined,
): number | undefined {
	const start = readTime(specs[segment.startIndex]!);
	const end = segment.finalReplyIndex >= 0 ? readTime(specs[segment.finalReplyIndex]!) : undefined;
	if (typeof start !== "number" || typeof end !== "number") return undefined;
	const span = end - start;
	return span > 0 ? span : undefined;
}

/**
 * 会被折进 chunk 的「过程元素」种类。
 *
 * 这份集合是 chunk 边界的唯一判据：**连续的过程元素串**合成一个 chunk，遇到
 * 任何不在集合里的元素就断开。于是 agent 一旦输出正文（`markdown`），正文留在
 * 外面，后面的工具重新开一个新 chunk —— 这正是 Devin 的行为（会话内
 * `work_group` 的 DOM 里，正文与用户消息都是 chunk 的同级节点，不在内部）。
 *
 * ⚠️ 不要把 `markdown` / `message-bubble` / `injection-bubble` / `system-*` /
 * `turn-usage` 放进来。它们断句靠的就是「不在这里」。
 */
const CHUNK_PROCESS_KINDS: ReadonlySet<string> = new Set([
	"tool-call",
	"tool-call-group",
	"tool-run-count",
	"activity-trace",
	"reasoning",
	"reasoning-steps",
	"reasoning-count",
	"web-search",
	"subagent-card",
	"auxiliary-content",
	"inline-permission",
]);

/** 一个 chunk 在 spec 序列里的位置：`[from, to)` 全是过程元素。 */
export type ChunkSpan = {
	/** 首个过程元素的下标。 */
	from: number;
	/** 末尾过程元素的**后一位**（不含）。 */
	to: number;
	/**
	 * 这一段是否紧邻文档末尾 —— 即「此刻还在发生的现场」。
	 *
	 * 只有它才可能是进行中的块。中间的历史串无论看起来多「活跃」都早已结束，
	 * 因此不会被判成 live（否则读历史文档时会看到一堆呼吸点）。
	 */
	live: boolean;
};

/**
 * 把元素序列切成 chunk 分段（连续过程元素串）。
 *
 * 与 {@link splitRoundSegments} 是**两个维度**，互不替代：
 *   - `splitRoundSegments` 切的是「用户回合」，喂给轮次导航轨（第 N 轮）；
 *   - `splitChunkSpans` 切的是「过程块」，只用于视觉折叠。
 * 一个用户回合可以包含多个 chunk（工具 → 正文 → 工具），这正是要的表现。
 *
 * 只返回过程元素个数 ≥ 1 的串；不含任何过程元素的区域不产生 chunk，于是
 * 连续的用户气泡天然不会各自开一个块。
 */
export function splitChunkSpans(specs: readonly ElementSpec[]): ChunkSpan[] {
	const out: ChunkSpan[] = [];
	let runStart = -1;
	const flush = (endExclusive: number) => {
		if (runStart < 0) return;
		out.push({ from: runStart, to: endExclusive, live: endExclusive === specs.length });
		runStart = -1;
	};
	for (let i = 0; i < specs.length; i++) {
		const isProcess = CHUNK_PROCESS_KINDS.has(specs[i]!.kind);
		if (isProcess) {
			if (runStart < 0) runStart = i;
			continue;
		}
		flush(i);
	}
	flush(specs.length);
	return out;
}

/**
 * 决定一个 chunk 折不折、用什么形态。返回 null = 整块内联。
 *
 * 这是**唯一**的折叠判定。旧的双路径（`planRoundFold` 以「最终回复」为界、
 * `planLiveRoundFold` 以「活跃元素」为界）对同一段文本给出相反结论，正是
 * 「工具 → 一句过程说明 → 又开窗」反复震荡的根源。这里彻底不认「最终回复」。
 *
 * 形态由这一段是否活跃决定：
 *   - 有元素还在跑 → `live`，头部报「正在处理 3m · 当前动作」
 *   - 其余 → `done`，头部报「已处理 4m 5s · 12.3k token」
 *
 * 不折的三种情况：
 *   1. `enabled === false` —— 设置里关了轮次折叠
 *   2. `expanded` —— 读者点了「提升为完整行」，整块回到顶层正常行
 *   3. **出错中断**：末尾的块（`span.live`）却没有任何活跃元素 —— 把错误
 *      残骸折起来只是把问题藏起来，读者点开前完全看不出出错了
 */
export function planChunkFold(
	specs: readonly ElementSpec[],
	span: ChunkSpan,
	options?: {
		/** 单功能开关（设置里可关）。 */
		enabled?: boolean;
		/** 读者手动把这一块提升为完整行。 */
		expanded?: boolean;
		/** 判定「这个元素还在跑」；不给则按「没有活跃元素」处理。 */
		isLiveSpec?: (spec: ElementSpec) => boolean;
	},
): { foldFrom: number; foldTo: number; mode: RoundFoldMode } | null {
	if (options?.enabled === false) return null;
	if (options?.expanded) return null;
	if (span.to - span.from < ROUND_FOLD_MIN) return null;

	// 历史块恒为 done，无论里面的元素是否还挂着过期的活跃标记。
	//
	// 位置优先于活跃度：一个早已结束的串里若还留着 `live` 标记（工具被中断没
	// 走完、流式 key 未清理），按活跃判 live 会让历史轮读起来像「正在处理 3 天
	// 前的那一轮」。活跃度只用来区分末块是「正在进行」还是「已经结束」。
	if (!span.live) return { foldFrom: span.from, foldTo: span.to, mode: "done" };

	// 末尾块：**恒折叠**，只在 live / done 两种形态间切换。
	//
	// ⚠️ 这一点是「拉扯」的根治点，绝不能退回到「某些情况下不折」。
	//
	// 曾经这里有两个 `return null` 分支（无活跃元素 → 视为出错中断；末块无活跃
	// 元素且后面没有活跃邻居 → 也视为中断）。它们让同一块在不同渲染帧里一会儿折、
	// 一会儿不折，而「不折」意味着整段工具卡从一行标题炸开成满屏 —— 读者看到的
	// 就是「新消息先冲出来、然后又被收回去」的来回拉扯。折叠决策必须关于
	// 「元素序列的内容」单调，而不能取决于「此刻还有没有人在跑」这种瞬时状态：
	//   工具跑完 → 正文还没开始流      → 曾经判「中断」，不折
	//   正文开始流式                    → 折
	//   正文流式结束                    → 又判「中断」，不折
	// 三步里同一个块折了又炸、炸了又折。
	//
	// 出错中断也**不需要**靠「不折」来暴露：出错的工具卡本身带着错误态（红框、
	// 错误信息），折进窗口后头部仍报时长，读者点开就能看到 —— 藏不住。
	if (!options?.isLiveSpec) return { foldFrom: span.from, foldTo: span.to, mode: "live" };

	let anyLive = false;
	for (let i = span.from; i < span.to; i++) {
		if (options.isLiveSpec(specs[i]!)) {
			anyLive = true;
			break;
		}
	}
	if (anyLive) return { foldFrom: span.from, foldTo: span.to, mode: "live" };
	// 末块但里面没有元素在跑：过程已收尾，只是正文可能还在下面流式。
	// 形态落成 done（头部从「正在处理」变成「已处理」），但块**仍然折着**。
	return { foldFrom: span.from, foldTo: span.to, mode: "done" };
}
