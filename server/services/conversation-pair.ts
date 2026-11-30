/**
 * conversation-pair.ts —— 把两个叙述者之间的往来消息合成一条时间线。
 *
 * 用途：给「A ⇄ B 互聊」提供可读的合并视图。NarraFork 里对端消息存放在
 * `narrator_buffered_messages`（`kind = "agent_message"`），`source_narrator_id`
 * 记录发送方；接收方是这一行的 `narrator_id`。这里只做**只读投影**：不搬消息、
 * 不改归属 —— 会话仍然是消息的唯一归属。
 *
 * 为什么按时间而不是序号合并：两个会话的 `seq` 各自独立计数，跨会话没有可比性，
 * `buffered_at` 是唯一共同时标。
 */

import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../db";
import { narratorBufferedMessages, narrators } from "../db/schema";

/** 合并视图里的一条消息。 */
export interface PairTimelineMessage {
	/** 接收方那一行的 id（不是发送方的 tool call）。 */
	id: string;
	/** 发送方会话 id。 */
	fromNarratorId: string;
	/** 接收方会话 id。 */
	toNarratorId: string;
	/** 发送方显示名；查询时一并解析，避免前端再发一次请求。 */
	fromName: string | null;
	/** 这一条的时间（ISO）。 */
	at: string;
	/** 正文预览，截断到 {@link PAIR_PREVIEW_CHARS}。 */
	preview: string;
	/** 这一条是否由 `firstNarratorId` 发出（决定气泡左右）。 */
	fromFirst: boolean;
}

/**
 * 单条正文在合并视图里保留多少字符。
 *
 * 合并视图是"谁在对谁说什么"的概览，不是全文阅读器；完整正文仍然在各自己的
 * 会话里读。取 400 大约是一两段话，足够判断这条消息在讲什么。
 */
const PAIR_PREVIEW_CHARS = 400;

/** 一次最多返回多少条。 */
export const PAIR_TIMELINE_MAX = 200;

export interface ReadPairTimelineOptions {
	firstNarratorId: string;
	secondNarratorId: string;
	/** 只取这个时间之后的（ISO 字符串），用于增量刷新。 */
	since?: string;
	limit?: number;
}

/**
 * 读取两个会话之间的往来消息，按时间升序合并。
 *
 * 采集条件：`kind = "agent_message"`，且**发送方与接收方恰好是这两方之一**。
 * 这样单边内容（用户输入、任务通知）不会混进时间线 —— 它们属于各自的会话，
 * 混进来会让读者看不出"谁在对谁说话"。
 */
export async function readPairTimeline(
	options: ReadPairTimelineOptions,
): Promise<{ messages: PairTimelineMessage[]; hasMore: boolean }> {
	const first = options.firstNarratorId;
	const second = options.secondNarratorId;
	const limit = Math.min(options.limit ?? PAIR_TIMELINE_MAX, PAIR_TIMELINE_MAX);

	const directions = or(
		// 第一条：first → second
		and(eq(narratorBufferedMessages.narratorId, second), eq(narratorBufferedMessages.sourceNarratorId, first)),
		// 第二条：second → first
		and(eq(narratorBufferedMessages.narratorId, first), eq(narratorBufferedMessages.sourceNarratorId, second)),
	);
	const conditions = [eq(narratorBufferedMessages.kind, "agent_message"), directions];
	if (options.since) {
		conditions.push(sql`${narratorBufferedMessages.bufferedAt} > ${options.since}`);
	}

	// 多取一条用来判断 hasMore，省掉一次 count 查询。
	const rows = await db
		.select({
			id: narratorBufferedMessages.id,
			narratorId: narratorBufferedMessages.narratorId,
			sourceNarratorId: narratorBufferedMessages.sourceNarratorId,
			text: narratorBufferedMessages.text,
			bufferedAt: narratorBufferedMessages.bufferedAt,
		})
		.from(narratorBufferedMessages)
		.where(and(...conditions))
		.orderBy(desc(narratorBufferedMessages.bufferedAt))
		.limit(limit + 1);

	const hasMore = rows.length > limit;
	const kept = (hasMore ? rows.slice(0, limit) : rows).reverse();

	// 发送方显示名：一次查完涉及的两个会话，缺失时留 null（前端显示 id 缩写）。
	const nameRows = await db
		.select({ id: narrators.id, title: narrators.title })
		.from(narrators)
		.where(inArray(narrators.id, [first, second]));
	const nameById = new Map(nameRows.map((row) => [row.id, row.title]));

	const messages: PairTimelineMessage[] = [];
	for (const row of kept) {
		const from = row.sourceNarratorId;
		if (!from) continue;
		const text = row.text.trim();
		if (!text) continue;
		messages.push({
			id: row.id,
			fromNarratorId: from,
			toNarratorId: row.narratorId,
			fromName: nameById.get(from) ?? null,
			at: row.bufferedAt,
			preview: text.length > PAIR_PREVIEW_CHARS ? `${text.slice(0, PAIR_PREVIEW_CHARS)}…` : text,
			fromFirst: from === first,
		});
	}
	return { messages, hasMore };
}
