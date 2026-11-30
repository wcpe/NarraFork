import { COMMUNICATION_LIMITS } from "@shared/narrator-communication";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { AppError, ValidationError } from "../lib/errors";
import {
	PAIR_TIMELINE_MAX,
	readPairTimeline,
} from "../services/conversation-pair";
import { mutateCommunication } from "../services/narrator-communication/service";
import { searchCommunicationCandidates } from "../services/search/communication-candidates";
import { narratorService } from "../services/narrator-service";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const mutationSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("connect"), targetNarratorId: id }),
	z.strictObject({ kind: z.literal("disconnect"), peerId: id }),
	z.strictObject({ kind: z.literal("split"), version }),
	z.strictObject({ kind: z.literal("restore"), version }),
]);
const querySchema = z.strictObject({
	q: z.string().max(COMMUNICATION_LIMITS.searchQueryChars).optional(),
	limit: z.coerce.number().int().min(1).max(COMMUNICATION_LIMITS.searchMaxLimit).optional(),
	targetId: id.optional(),
	purpose: z.literal("manual-connect").optional(),
});
/** 互聊时间线的查询参数。`since` 用于增量刷新，`limit` 上限由服务端再夹一次。 */
const timelineQuerySchema = z.strictObject({
	since: z.string().max(64).optional(),
	limit: z.coerce.number().int().min(1).max(PAIR_TIMELINE_MAX).optional(),
});
const searches = new Map<string, { at: number; count: number }>();
function admitSearch(userId: string): void {
	const now = Date.now();
	const existing = searches.get(userId);
	if (existing && now - existing.at < 60_000) {
		if (++existing.count > 120)
			throw new AppError(
				"Communication search rate limit exceeded",
				429,
				"COMMUNICATION_SEARCH_RATE_LIMIT",
			);
		return;
	}
	if (searches.size >= 5000) {
		for (const [key, value] of searches) if (now - value.at >= 60_000) searches.delete(key);
		if (searches.size >= 5000)
			throw new AppError("Communication search is busy", 503, "SEARCH_QUERY_BUSY");
	}
	searches.set(userId, { at: now, count: 1 });
}
async function readCommunicationBody(c: Context): Promise<unknown> {
	const reader = c.req.raw.body?.getReader();
	if (!reader) throw new ValidationError("A JSON request body is required");
	const bytes = new Uint8Array(4096);
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (chunk.value.byteLength > bytes.byteLength - size) {
				void reader.cancel().catch(() => {});
				throw new AppError("Communication request is too large", 413, "REQUEST_TOO_LARGE");
			}
			bytes.set(chunk.value, size);
			size += chunk.value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
	} catch {
		throw new ValidationError("The request body must be valid JSON");
	}
}
/** Mount AFTER the existing narrator authentication and PostgreSQL surface guard. */
export interface NarratorCommunicationRoutesDeps {
	search: typeof searchCommunicationCandidates;
	mutate: typeof mutateCommunication;
	timeline: typeof readPairTimeline;
	assertReadable: (
		narratorId: string,
		acl: { userId: string; isAdmin: boolean },
	) => Promise<void>;
}

export function registerNarratorCommunicationRoutes(
	app: Hono,
	overrides: Partial<NarratorCommunicationRoutesDeps> = {},
): void {
	const dependencies: NarratorCommunicationRoutesDeps = {
		search: searchCommunicationCandidates,
		mutate: mutateCommunication,
		timeline: readPairTimeline,
		/**
		 * 会话语权校验。走 `narratorService.getById` 的 ACL 参数而不是自己重算：
		 * 可见性/受众规则只应有一份实现，这里再写一遍必然会与主路径漂移。
		 */
		assertReadable: async (narratorId, acl) => {
			await narratorService.getById(narratorId, acl, { signal: undefined });
		},
		...overrides,
	};
	app.get("/:id/communication/candidates", async (c) => {
		const source = id.safeParse(c.req.param("id"));
		const query = querySchema.safeParse(c.req.query());
		if (!source.success || !query.success)
			throw new ValidationError("Invalid communication candidate query");
		const user = c.get("user");
		admitSearch(user.sub);
		return c.json(
			await dependencies.search(
				source.data,
				{ userId: user.sub, isAdmin: user.role === "admin" },
				{
					query: query.data.q,
					limit: query.data.limit,
					signal: c.req.raw.signal,
					...(query.data.targetId !== undefined && { targetId: query.data.targetId }),
					...(query.data.purpose !== undefined && { purpose: query.data.purpose }),
				},
			),
		);
	});
	app.post("/:id/communication", async (c) => {
		const source = id.safeParse(c.req.param("id"));
		const mutation = mutationSchema.safeParse(await readCommunicationBody(c));
		if (!source.success || !mutation.success)
			throw new ValidationError("Invalid communication mutation");
		const user = c.get("user");
		return c.json(
			await dependencies.mutate(
				source.data,
				{ userId: user.sub, isAdmin: user.role === "admin" },
				mutation.data,
			),
		);
	});
	/**
	 * 两个叙述者之间的往来时间线（互聊合并视图）。
	 *
	 * 只读投影：读 `narrator_buffered_messages` 里双方互发的 `agent_message`，
	 * 按时间合并。权限沿用会话读权限——能读 `:id` 且能读 `peerId` 才能看两者之间的
	 * 对话，避免借这个接口看到本无权访问的会话内容。
	 */
	app.get("/:id/communication/timeline/:peerId", async (c) => {
		const source = id.safeParse(c.req.param("id"));
		const peer = id.safeParse(c.req.param("peerId"));
		const query = timelineQuerySchema.safeParse(c.req.query());
		if (!source.success || !peer.success || !query.success)
			throw new ValidationError("Invalid communication timeline query");
		if (source.data === peer.data) throw new ValidationError("A timeline needs two narrators");
		const user = c.get("user");
		const acl = { userId: user.sub, isAdmin: user.role === "admin" };
		// 两端都要能读：只校验一端会让这个接口成为越权读另一会话的通道。
		await Promise.all([
			dependencies.assertReadable(source.data, acl),
			dependencies.assertReadable(peer.data, acl),
		]);
		return c.json(
			await dependencies.timeline({
				firstNarratorId: source.data,
				secondNarratorId: peer.data,
				...(query.data.since !== undefined && { since: query.data.since }),
				...(query.data.limit !== undefined && { limit: query.data.limit }),
			}),
		);
	});
}
