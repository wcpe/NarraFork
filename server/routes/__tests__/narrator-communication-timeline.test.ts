/**
 * narrator-communication-timeline.test.ts —— 互聊合并视图的路由契约。
 *
 * 这个接口跨两个会话读内容，所以重点不在"能不能读"，而在**越权边界**：
 * 只校验一端就会让它变成偷看另一会话的通道。下面把两端都钉住。
 */

import { expect, test } from "bun:test";
import { Hono } from "hono";
import { AppError } from "../../lib/errors";
import type { PairTimelineMessage } from "../../services/conversation-pair";
import { registerNarratorCommunicationRoutes } from "../narrator-communication";

let count = 0;

function fixture(options: {
	/** 允许读取的会话 id；其余一律拒绝。 */
	readable?: readonly string[];
	timelineResult?: { messages: PairTimelineMessage[]; hasMore: boolean };
	failure?: AppError;
} = {}) {
	const app = new Hono();
	const calls: Array<{ kind: string; args: unknown[] }> = [];
	const userId = `timeline-user-${++count}`;
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: 2147483647 });
		await next();
	});
	app.onError((error, c) =>
		c.json(
			{ code: error instanceof AppError ? error.code : "INTERNAL" },
			error instanceof AppError ? (error.statusCode as 400) : 500,
		),
	);
	registerNarratorCommunicationRoutes(app, {
		search: async () => ({ items: [], hasMore: false }),
		mutate: async () => ({ changed: true }),
		timeline: async (...args) => {
			calls.push({ kind: "timeline", args });
			if (options.failure) throw options.failure;
			return options.timelineResult ?? { messages: [], hasMore: false };
		},
		assertReadable: async (narratorId) => {
			calls.push({ kind: "assertReadable", args: [narratorId] });
			if (options.readable && !options.readable.includes(narratorId)) {
				throw new AppError("Narrator not found", 404, "NOT_FOUND");
			}
		},
	});
	return { app, calls, userId };
}

test("两边都能读时返回合并时间线", async () => {
	const sample: PairTimelineMessage = {
		id: "m1",
		fromNarratorId: "a",
		toNarratorId: "b",
		fromName: "A",
		at: "2026-01-01T00:00:00.000Z",
		preview: "hello",
		fromFirst: true,
	};
	const { app, calls } = fixture({
		readable: ["a", "b"],
		timelineResult: { messages: [sample], hasMore: true },
	});
	const res = await app.request("/a/communication/timeline/b");
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ messages: [sample], hasMore: true });
	expect(calls.filter((c) => c.kind === "assertReadable").flatMap((c) => c.args)).toEqual([
		"a",
		"b",
	]);
	expect(calls.find((c) => c.kind === "timeline")?.args[0]).toMatchObject({
		firstNarratorId: "a",
		secondNarratorId: "b",
	});
});

test("peer 读不到时拒绝，且不读取任何消息", async () => {
	// 这是本接口最重要的一条：只校验一端就等于开放了越权读。
	const { app, calls } = fixture({ readable: ["a"] });
	const res = await app.request("/a/communication/timeline/b");
	expect(res.status).toBe(404);
	expect(calls.some((c) => c.kind === "timeline")).toBe(false);
});

test("自己和自己不构成时间线", async () => {
	const { app, calls } = fixture({ readable: ["a"] });
	const res = await app.request("/a/communication/timeline/a");
	expect(res.status).toBe(400);
	expect(calls.some((c) => c.kind === "timeline")).toBe(false);
});

test("since 与 limit 透传给读取层", async () => {
	const { app, calls } = fixture({ readable: ["a", "b"] });
	await app.request(
		`/a/communication/timeline/b?since=${encodeURIComponent("2026-01-01T00:00:00.000Z")}&limit=5`,
	);
	expect(calls.find((c) => c.kind === "timeline")?.args[0]).toMatchObject({
		since: "2026-01-01T00:00:00.000Z",
		limit: 5,
	});
});

test("limit 越界被拒绝", async () => {
	const { app } = fixture({ readable: ["a", "b"] });
	const res = await app.request("/a/communication/timeline/b?limit=100000");
	expect(res.status).toBe(400);
});

test("非法 id 被拒绝", async () => {
	const { app } = fixture({ readable: ["a", "b"] });
	const res = await app.request("/a/communication/timeline/%2e%2e%2fetc");
	expect(res.status).toBe(400);
});
