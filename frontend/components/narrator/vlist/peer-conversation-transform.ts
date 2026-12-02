/**
 * peer-conversation-transform.ts —— 把对等往来消息插进渲染单元序列。纯函数，零 DOM。
 *
 * 时间锚定算法照抄 `team-conversation-transform.ts:mergeTeamEvents` 的三个要点：
 *
 *   1. **每个单元的时间 = 它首个源消息的 createdAt**；没有时间的单元继承前一个，
 *      尾部无时间的单元记为 +∞（存活中的流式行），所以新消息排在它之前。
 *   2. **平局时往来消息排在本地消息之后** —— 同一毫秒里发生的事，先显示本会话
 *      已有的那条，读者不会觉得自己错乱。
 *   3. **早于首个已加载单元的消息不插** —— 那属于上页，硬插会让分页边界抖动。
 *
 * 与 team 的关键区别：team 插的是**单行分隔符**，这里插的是**完整气泡元素**
 * （带发送方、方向、正文预览），因为它本身就是一条消息，不是一个事件标签。
 */

import type { AdapterRenderUnit, ElementSpec } from "@shared/pretext-layout/segment-adapter";
import type { PeerConversationMessage, PeerConversationMode } from "../peer-conversation-mode";

/** 合成出来的对等消息元素的 key 前缀。 */
const PEER_ELEMENT_PREFIX = "peermsg-";

/**
 * 解析时间戳。
 *
 * ⚠️ 必须同时吃 ISO 与 SQLite 的 `YYYY-MM-DD HH:MM:SS`：`buffered_at` 是
 * SQLite 的 `datetime('now')`（无 `T`、无时区），而前端合成的时间常常是
 * `toISOString()`。`Date.parse` 对后者的处理因引擎而异（Chrome 认作**本地**
 * 时间），直接用它会让两个时标差出整个时区、消息插到完全错误的位置。
 *
 * 无时区的形态按 UTC 解析：服务端写的是 UTC，读者所在时区与消息顺序无关。
 */
function parseAt(value: unknown): number {
	if (typeof value !== "string") return Number.NaN;
	const trimmed = value.trim();
	if (!trimmed) return Number.NaN;
	// 带 `T` 或显式时区偏移的交给 Date.parse（它对这些形态是可靠的）。
	if (trimmed.includes("T") || /[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
		const at = Date.parse(trimmed);
		return Number.isNaN(at) ? Number.NaN : at;
	}
	// `YYYY-MM-DD HH:MM:SS[.sss]` → 补 `T` 与 `Z`，显式按 UTC 解析。
	const normalized = `${trimmed.replace(" ", "T")}Z`;
	const at = Date.parse(normalized);
	return Number.isNaN(at) ? Number.NaN : at;
}

/** 一条往来消息 → 它的元素 key（跨重建稳定）。 */
export function peerElementKey(messageId: string): string {
	return `${PEER_ELEMENT_PREFIX}${messageId}`;
}

/** 元素 key 是否来自对等合流（供下游识别，不需要反解）。 */
export function isPeerElementKey(key: string): boolean {
	return key.startsWith(PEER_ELEMENT_PREFIX);
}

/**
 * 一个渲染单元的时间：取它首个源消息的 `createdAt`。
 *
 * 返回 undefined 表示这个单元没有可用时间（例如合成出来的卡片）。调用方按
 * 「继承前一个 / 尾部记 +∞」处理。
 */
function unitTimeMs(unit: AdapterRenderUnit): number | undefined {
	let first: { createdAt?: unknown } | undefined;
	if (unit.kind === "segment") {
		// 三种段形态里只有 message 与 tool-run 带源消息；其余段没有可用的时间锚。
		if (unit.seg.kind === "message") first = unit.seg.msg as { createdAt?: unknown };
		else if (unit.seg.kind === "tool-run") {
			first = unit.seg.sourceMessages[0] as { createdAt?: unknown } | undefined;
		}
	} else if (unit.kind === "activity") {
		first = unit.sourceMessages[0] as { createdAt?: unknown } | undefined;
	}
	const createdAt = first?.createdAt;
	if (typeof createdAt !== "string") return undefined;
	const at = parseAt(createdAt);
	return Number.isNaN(at) ? undefined : at;
}

/** 一条往来消息 → 一个元素单元。 */
function messageUnit(message: PeerConversationMessage, peerName: string): AdapterRenderUnit {
	const at = parseAt(message.at);
	const spec: ElementSpec = {
		kind: "peer-message",
		key: peerElementKey(message.id),
		data: {
			messageId: message.id,
			fromNarratorId: message.fromNarratorId,
			toNarratorId: message.toNarratorId,
			fromName: message.fromName?.trim() || peerName,
			outgoing: message.fromFirst,
			preview: message.preview,
			at: Number.isNaN(at) ? undefined : at,
		},
		// 对等消息自成一行，不参与任何折叠：它是「对方说的话」，折进我的工作过程
		// 里读者就分不清哪句是结论、哪句是对方插进来的。
		opts: { inRun: false, isLast: true, opened: true },
	};
	return { kind: "element", spec };
}

/**
 * 把往来消息按时间插进单元序列。
 *
 * @returns `{ units, inserted }`；`inserted === 0` 时 `units` 是传入的**原引用**
 *          （调用方可据此跳过下游重算）。
 */
export function applyPeerConversation(
	units: readonly AdapterRenderUnit[],
	mode: Pick<PeerConversationMode, "messages" | "peerName">,
): { units: readonly AdapterRenderUnit[]; inserted: number } {
	const messages = mode.messages;
	if (messages.length === 0) return { units, inserted: 0 };

	// 先算每个单元的时间锚。
	//
	// 三档优先级：
	//   1. 单元自己有真实时间（源消息带 createdAt）→ 用它；
	//   2. 没有真实时间但后面还有单元 → 继承前一个已知时间（夹在中间，位置靠邻居定）；
	//   3. **没有真实时间且它是尾部连续段的最后一个** → +∞：这些是还在流式
	//      增长的单元（合成卡片 / 流式正文），新消息必须排在它们之前。
	//
	// 第 3 档不能靠「继承后是否为 -∞」判断：一个尾部单元前面只要有别的有时间的
	// 单元，它就会继承到那个时间，看起来像「有时间的旧消息」—— 但它实际还在长。
	const times: number[] = new Array(units.length);
	const hasOwnTime: boolean[] = new Array(units.length);
	let lastKnown: number | undefined;
	for (let i = 0; i < units.length; i++) {
		const own = unitTimeMs(units[i]!);
		hasOwnTime[i] = own !== undefined;
		if (own !== undefined) lastKnown = own;
		times[i] = own ?? lastKnown ?? Number.NEGATIVE_INFINITY;
	}
	// 从尾部往前，把「自身无时间」的连续段标成 +∞。
	for (let tail = units.length - 1; tail >= 0 && !hasOwnTime[tail]; tail--) {
		times[tail] = Number.POSITIVE_INFINITY;
	}

	// 没有单元时不存在「早于窗口」的概念：全部照常输出。
	const firstUnitTime = units.length > 0 ? times[0]! : Number.NEGATIVE_INFINITY;

	// 排序稳定的待插队列（`(at, id)` 升序）。
	// 早于首个已加载单元的消息直接丢弃：它们属于上页，硬插会让分页边界抖动。
	const pending = messages
		.map((message) => {
			const at = parseAt(message.at);
			return { message, at };
		})
		.filter((entry) => Number.isNaN(entry.at) || entry.at >= firstUnitTime)
		.sort((a, b) =>
			a.at !== b.at ? a.at - b.at : a.message.id.localeCompare(b.message.id),
		);

	const out: AdapterRenderUnit[] = [];
	let cursor = 0;

	/** 插入所有「时间 <= boundary」的往来消息。 */
	const flushUntil = (boundary: number): void => {
		while (cursor < pending.length) {
			const next = pending[cursor]!;
			const at = Number.isNaN(next.at) ? Number.NEGATIVE_INFINITY : next.at;
			if (at > boundary) break;
			out.push(messageUnit(next.message, mode.peerName));
			cursor += 1;
		}
	};

	for (let i = 0; i < units.length; i++) {
		const time = times[i]!;
		// 先插**严格早于**本单元的消息，再输出本单元，最后插**同一时刻**的消息。
		// 这个两步拆开是「平局时本地消息在前」的实现：同一毫秒里的往来消息
		// 落在本单元之后，读者看到的是自己的那条先发生。
		//
		// +∞（尾部流式单元）不设上界：所有还没插的都应该排在它之前 —— 它们
		// 已经发生完了，而这个单元还在长。
		if (time === Number.POSITIVE_INFINITY) {
			flushUntil(Number.POSITIVE_INFINITY);
		} else {
			flushUntil(time - 1);
		}
		out.push(units[i]!);
		if (time !== Number.POSITIVE_INFINITY) flushUntil(time);
	}
	// 比所有单元都晚的（含时间不可比的尾部）追加到末尾。
	flushUntil(Number.POSITIVE_INFINITY);

	const inserted = cursor;
	if (inserted === 0) return { units, inserted: 0 };
	return { units: out, inserted };
}
