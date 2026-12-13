/**
 * round-group-compose.ts — 把「chunk 折叠计划」变成真实的元素序列。纯函数，零 DOM。
 *
 * 装配点只有一个：`buildPretextDocumentLayout` 在 manifest 建好之后、返回之前。
 * 那时 `items` 已经是 `{ spec, measured }` 形态，每个元素的高度都已经算好了 ——
 * 所以合成既不需要重测，也不会影响任何其他元素的高度。
 *
 * 折叠的单位是 **chunk**（一段连续过程元素），不是「用户回合」。正文与用户气泡
 * 都在块外面，于是 agent 在工具之间输出一句过程说明不会让窗口塌陷。
 *
 * 三个必须守住的约束：
 *   1. **只有在折叠条自身高度已知时才合成**。收起态高度是常量（measure 层给的），
 *      所以这一条总是成立；但展开态要等渲染层实测，因此合成时一律按**收起态**
 *      高度建 spec，展开后由实测覆盖。
 *   2. **不碰被折叠元素本身**。它们原样搬进 `folded` 数组，键、测量、身份全不变；
 *      只是不再出现在顶层序列里。这也意味着它们不再参与虚拟化 —— 折叠态的收益。
 *   3. **一段区间被折叠后，前后元素的 `unitStart` 要重算**。否则折叠条前会出现
 *      原本给「一段的起始」留的更大间隙，视觉上像多了一个空档。
 */

import type { MeasuredElement } from "@shared/pretext-layout/prepared-block";
import type { ElementSpec } from "@shared/pretext-layout/segment-adapter";
import { type RoundGroupData, roundGroupHeaderHeight } from "./measure/measure-round-group";
import {
	type ChunkSpan,
	planChunkFold,
	type RoundFoldMode,
	splitChunkSpans,
} from "./round-group";

/** 一个已就绪的列表项（spec + 已测高度），与 manifest 的产物同形。 */
export type ComposableItem = {
	spec: ElementSpec;
	measured: MeasuredElement;
};

export type ComposeRoundGroupsOptions = {
	/**
	 * 这个会话是不是子代理。
	 *
	 * 子代理的「用户」消息是父代理派发的任务（`origin="assistant"`），切轮判据
	 * 与主会话不同 —— 见 `isRoundStartSpec`。传 false / 不传按主会话处理。
	 */
	isSubagent?: boolean;
	/** 读者的「折叠已完成轮次」偏好（设置里可关）。 */
	enabled: boolean;
	/**
	 * 已由读者「提升为完整行」的块（按块首 spec 的 key 记）—— 这些块整块内联。
	 */
	expandedRoundKeys?: ReadonlySet<string>;
	/**
	 * 已由读者点开做盒内预览的块（按块首 spec 的 key 记）。
	 *
	 * 默认**恒为收起**：收起态高度是常量，与 live/done 无关，所以块在结算时几何
	 * 不变。旧实现里 live 块默认展开、还另有一个 `closedRoundKeys` 反向集合，
	 * 那一对集合正是「同一块在两种默认态之间反复切换」的载体，已全部移除。
	 */
	previewRoundKeys?: ReadonlySet<string>;
	/** 判定「这个元素还在跑」的谓词；不给则按「没有活跃元素」处理。 */
	isLiveSpec?: (spec: ElementSpec) => boolean;
	/** 读元素时间（用于算这一轮跑了多久）。 */
	readTime?: (spec: ElementSpec) => number | undefined;
	/**
	 * 轮首 spec → 该轮时长（ms）。**首选来源**。
	 *
	 * 为什么需要它：折叠区间里只有用户气泡带 `createdAt`；工具卡的 data 不带时间戳，
	 * 最终回复是 markdown（data 就是一个纯字符串）。于是「轮首 → 收尾」两端永远取不
	 * 齐，折叠条只剩光秃秃的「已处理」—— 实测就是这样。后端的轮次索引已算好每轮用
	 * 时，这里按轮首查表；查不到才退回 {@link readTime} 的猜测式算法。
	 */
	readDuration?: (headSpec: ElementSpec) => number | undefined;
	/**
	 * 轮首 spec → 该轮 token 用量。查不到返回 undefined（那一轮不出 token 段）。
	 *
	 * 与 {@link readDuration} 同一来源（后端轮次索引），所以两者永远同源、不会一个
	 * 有一无。provider 不回报 usage 时后端就不写这个字段，这里自然为 undefined。
	 */
	readTokens?: (headSpec: ElementSpec) => number | undefined;
	/** 拼标题（宿主注入，负责本地化与 token 格式）。 */
	buildTitle: (input: {
		durationMs: number | undefined;
		tokens: number | undefined;
		/**
		 * 块首元素的 spec（只读，供宿主按需查表）。
		 *
		 * 这里给元素而不是轮序号：chunk 与「第 N 轮」不是同一个维度，一个用户回合
		 * 可以切成多块，用轮序号会让多块拿到同一个身份。
		 */
		headSpec: ElementSpec | undefined;
		/** 这一块是进行中的块（限高窗口）还是已完成的块。 */
		mode: RoundFoldMode;
		/**
		 * 进行中块的过程元素（供宿主推导当前阶段短语）。已完成块传空数组。
		 *
		 * 传元素而不是已算好的字符串：阶段短语的推导是纯函数但要读 `toolName` /
		 * `inputJson`，那属于 adapter 的产物形状；把它留在 `vlist/` 内推导，
		 * 宿主只负责本地化。
		 */
		liveSpecs: readonly ElementSpec[];
	}) => string;
	/**
	 * 进行中轮是否折进限高窗口。默认跟随 `enabled`。
	 *
	 * 与已完成轮共用一个开关（「折叠轮次」），因为它们回答的是同一个问题：
	 * 想不想看这一轮的过程。分开两个开关只会让设置页更难解释。
	 */
	liveEnabled?: boolean;
};

/**
 * 折叠条的稳定 key：以块首元素的 key 派生，跨重排稳定。
 *
 * 「块首」而不是「轮首」：chunk 由连续过程元素串界定，一个用户回合可以切成
 * 多块，各自需要自己的 key（否则展开态会串到同一轮的其它块上）。
 */
export function roundGroupKey(span: ChunkSpan, specs: readonly ElementSpec[]): string {
	const head = specs[span.from];
	return `roundgroup-${head?.key ?? `chunk-${span.from}`}`;
}

/**
 * 折叠条标题：`已处理 2m 14s · 12.3k token`。
 *
 * 两段都是**可选且独立**的：
 *   - 时长查不到（老数据没有时间戳）→ 只出 token，或退化成光秃秃的「已处理」；
 *   - token 查不到（provider 没回报 usage）→ 只出时长。
 * 绝不编数字：缺哪段就不写哪段。
 */
export function formatRoundFoldTitle(
	doneLabel: string,
	durationMs: number | undefined,
	tokens?: number | undefined,
): string {
	const parts: string[] = [];
	if (typeof durationMs === "number" && durationMs > 0) {
		parts.push(formatSpan(durationMs));
	}
	const tokenText = formatTokenCount(tokens);
	if (tokenText) parts.push(`${tokenText} token`);
	if (parts.length === 0) return doneLabel;
	return `${doneLabel} ${parts.join(" · ")}`;
}

/**
 * 进行中轮的折叠头：`正在处理 17m 6s · 正在跑测试`。
 *
 * 与已完成轮的标题刻意不同构：那边报的是「花了多久 + 多少 token」（已结算的
 * 成本），这边报的是「跑了多久 + 现在在干什么」。token 对进行中的轮没有意义
 * （用量还没结算，中途的数字只会跳），所以这里只接时长与阶段短语。
 *
 * 阶段短语为空时（这一轮还没用工具，纯在思考）就只出时长，不编一句"正在工作"。
 */
export function buildLiveRoundTitle(
	workingLabel: string,
	durationMs: number | undefined,
	phasePhrase: string | undefined,
): string {
	const hasDuration = typeof durationMs === "number" && durationMs > 0;
	const phrase = phasePhrase?.trim();
	if (!hasDuration && !phrase) return workingLabel;
	// 只有时长时用空格（"正在处理 45s" 读起来像一句话）；有短语时用 ` · `
	// 分隔三段，因为短语自己带语气，用空格连会和时长黏成一串数字。
	if (!phrase) return `${workingLabel} ${formatSpan(durationMs as number)}`;
	if (!hasDuration) return `${workingLabel} ${phrase}`;
	return `${workingLabel} ${formatSpan(durationMs)} · ${phrase}`;
}

/** 紧凑时长：45s / 2m 14s / 1h 5m。只接受正数（调用方已保证）。 */
function formatSpan(ms: number): string {
	const totalSec = Math.round(ms / 1000);
	if (totalSec < 1) return "<1s";
	if (totalSec < 60) return `${totalSec}s`;
	const minutes = Math.floor(totalSec / 60);
	const restSec = totalSec % 60;
	if (minutes < 60) return restSec > 0 ? `${minutes}m ${restSec}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMin = minutes % 60;
	return restMin > 0 ? `${hours}h ${restMin}m` : `${hours}h`;
}

/**
 * token 紧凑文案：980 / 1.2k / 12.3k / 340k / 1.5M。非正数 → ""（不显示）。
 *
 * 千位以内保留一位小数直到整数部分到三位（`< 100`），再大就取整 —— 时间线那一行
 * 很短，一位小数是「这个数字大概多大」的唯一线索，但 340.0k 就只是噪音了。
 */
export function formatTokenCount(tokens: number | undefined): string {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
	if (tokens < 1000) return String(Math.round(tokens));
	if (tokens < 1_000_000) {
		const value = tokens / 1000;
		return `${value < 100 ? value.toFixed(1) : Math.round(value)}k`;
	}
	const value = tokens / 1_000_000;
	return `${value < 100 ? value.toFixed(1) : Math.round(value)}M`;
}

/**
 * 一轮里所有文件改动的增删行数之和。
 *
 * 直接复用每个工具卡自己的 `data.diffStats`（由 `toolDiffStatsFields` 在 adapter
 * 层算好、并从工具元数据读取权威值），而不是在这里重算 diff：重算必然要碰
 * `inputJson` 的截断副本，会把「被砍掉一半的内容」当成真实改动计数。
 *
 * ⚠️ 语义同 `resolveFileDiffStats`：**没测量到不等于 0**。全部元素都没有行数时
 * 返回 undefined（折叠头不显示这一段），只有真的测到 0 才显示 +0/-0 —— 否则
 * 一次 Bash-only 的轮会看起来「改了 0 行」，比不显示更容易误导。
 */
export function sumRoundDiffStats(
	folded: readonly { spec: ElementSpec }[],
): { added: number; removed: number } | undefined {
	let added = 0;
	let removed = 0;
	let measured = false;
	for (const item of folded) {
		const stats = (item.spec.data as { diffStats?: unknown } | null | undefined)?.diffStats;
		if (!stats || typeof stats !== "object") continue;
		const { added: a, removed: r } = stats as { added?: unknown; removed?: unknown };
		if (typeof a !== "number" || typeof r !== "number") continue;
		if (!Number.isFinite(a) || !Number.isFinite(r)) continue;
		added += a;
		removed += r;
		measured = true;
	}
	return measured ? { added, removed } : undefined;
}

/**
 * 把元素序列按轮折叠计划重写。
 *
 * 返回新数组；没有任何一轮被折时**返回原引用**（调用方可据此跳过下游重算）。
 */
export function composeRoundGroups(
	items: readonly ComposableItem[],
	options: ComposeRoundGroupsOptions,
): readonly ComposableItem[] {
	const specs = items.map((item) => item.spec);
	// 视觉折叠走 **chunk 分段**，不是轮分段。
	//
	// chunk = 一段连续的过程元素。正文（`markdown`）与用户气泡都在它外面，因此
	// agent 在工具之间说一句话不会让整轮塌陷 —— 它只是把过程切成前后两块。旧实现
	// 以「本轮最后一个正文」为界，那句过程说明就成了「最终回复」，于是窗口塌陷、
	// 工具裸奔散开，下一个工具到达又重新开窗：读者看到的是反复收纳又脱离。
	const spans = splitChunkSpans(specs);
	const plans: Array<{
		span: ChunkSpan;
		foldFrom: number;
		foldTo: number;
		mode: RoundFoldMode;
	}> = [];
	for (const span of spans) {
		const headKey = specs[span.from]?.key;
		const expanded = headKey ? options.expandedRoundKeys?.has(headKey) : false;
		const fold = planChunkFold(specs, span, {
			enabled: options.liveEnabled ?? options.enabled,
			expanded,
			isLiveSpec: options.isLiveSpec,
		});
		if (fold) plans.push({ span, ...fold });
	}
	if (plans.length === 0) return items;

	// 按区间起点排序后一遍扫描重写。
	plans.sort((a, b) => a.foldFrom - b.foldFrom);
	const out: ComposableItem[] = [];
	let cursor = 0;
	let planIndex = 0;

	while (cursor < items.length) {
		const plan = plans[planIndex];
		if (!plan || cursor !== plan.foldFrom) {
			out.push(items[cursor]!);
			cursor += 1;
			continue;
		}
		// 折叠 [foldFrom, foldTo)：整段过程元素一起进块。正文与用户气泡都在
		// 区间之外，所以块不会吞掉任何读者的正文。
		const folded = items.slice(plan.foldFrom, plan.foldTo);
		const head = specs[plan.span.from];
		// 时长与 token：都先问后端索引（唯一可靠来源），查不到才退回按元素时间猜。
		const durationMs =
			(head ? options.readDuration?.(head) : undefined) ??
			(options.readTime ? spanOf(folded, specs, options.readTime) : undefined);
		const tokens = head ? options.readTokens?.(head) : undefined;
		const headerHeight = roundGroupHeaderHeight();
		const diffStats = sumRoundDiffStats(folded);
		const data: RoundGroupData = {
			title: options.buildTitle({
				durationMs,
				tokens,
				headSpec: head,
				mode: plan.mode,
				liveSpecs: plan.mode === "live" ? folded.map((entry) => entry.spec) : [],
			}),
			childCount: folded.length,
			...(diffStats ? { diffStats } : {}),
			/** 进行中的块：渲染层据此切换到限高窗口形态（高度上界 + 不显示「提升为完整行」以外的收尾动作）。 */
			mode: plan.mode,
		};
		out.push({
			spec: {
				kind: "round-group",
				key: roundGroupKey(plan.span, specs),
				// `unitId` 让 LOD morph 把「折叠条」和「展开后的内容」认作同一处 ——
				// 但两者元素数不同，是 1:N，因此不设（见 CONTRACT §4.7 的 1:N 说明）。
				// 块首的 key 作为身份凭据挂在 data 上，供展开态按键托管。
				data: {
					...data,
					roundKey: head?.key ?? "",
					// 折叠进去的元素本身也挂在 data 上：渲染层要按「原样」把它们画出来
					// （每个仍是自己的 RenderXxx），而 shell 只能拿到 spec，拿不到
					// 已从顶层序列里移除的那一段。键与测量都在这里，渲染时直接用。
					folded,
				},
				// `unitStart` 让折叠条充当一段的起点（它原本折掉的首元素可能带这个标记）。
				...(items[plan.foldFrom]?.spec.unitStart ? { unitStart: true } : {}),
				// 折叠块本身不再进任何折叠组（它已经是折叠结果）。
				//
				// `open` 决定收起 / 盒内预览两态。默认**恒为收起**，只在读者点开时
				// 变 true —— 于是收起态高度是常量，块在 live↔done 之间结算时几何
				// 不变，虚拟列表不会因为一次形态切换而重排。
				// 第三种态（提升为完整行）不产生这个元素，内容回到顶层正常行。
				opts: {
					open: options.previewRoundKeys?.has(head?.key ?? "") === true,
				},
			},
			measured: {
				height: headerHeight,
				blocks: [],
				frame: { blocks: [], contentHeight: headerHeight, usedWidth: 0 },
				contentWidth: 0,
				usedWidth: 0,
			},
		});
		cursor = plan.foldTo;
		planIndex += 1;
	}

	return out;
}

/**
 * 一个 chunk 的时长：块首 → 块内最后一个带时间戳的元素。
 *
 * ⚠️ 不能用「两个端点」直接相减：正文是 `markdown`，它的 data 就是一个纯字符串
 * （`block.text`），**不带时间戳**。所以终点取**块内最后一个带时间戳的元素**
 * （工具卡 / 系统卡都带 createdAt）。取不到就退化成无时长，绝不编数字。
 *
 * 块内元素本身就全是过程元素（工具卡、推理块……），时间戳的覆盖比过去按「轮」
 * 猜要好得多：过去要跨过轮首用户气泡和最终回复两端，那两个端点常常都取不到。
 */
function spanOf(
	folded: readonly ComposableItem[],
	specs: readonly ElementSpec[],
	readTime: (spec: ElementSpec) => number | undefined,
): number | undefined {
	const head = folded[0]?.spec;
	const start = head ? readTime(head) : undefined;
	if (typeof start !== "number") return undefined;

	let end: number | undefined;
	for (let i = folded.length - 1; i >= 0; i--) {
		const at = readTime(folded[i]!.spec);
		if (typeof at === "number") {
			end = at;
			break;
		}
	}
	if (typeof end !== "number") return undefined;
	const span = end - start;
	return span > 0 ? span : undefined;
}
