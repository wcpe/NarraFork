/**
 * narrator-compact-model.test.ts —— 压缩模型选择的开关语义。
 *
 * 覆盖两件事：
 * 1. `summaryModelFollowsSession` 关闭时，压缩沿用 `agent.summaryModel`（旧行为）。
 * 2. 开启后，压缩改用被压缩会话当前使用的模型，且会话留空时按 `__default__` 解析。
 *
 * 断言落在 `generateCompactSummary` 的模型参数（第 5 个位置参数）上：那是压缩
 * 真正交给摘要生成的模型值，比断言中间变量更接近实际行为。
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narrators } from "../../db/schema";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";

const fixture = getRuntimeTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const realNarratorWs = { ...(await import("../../websocket/narrator-ws")) };
mock.module("../../websocket/narrator-ws", () => ({
	...realNarratorWs,
	broadcastToNarrator: () => {},
}));

const { runCustomCompact } = await import("../narrator-compact");
const { narratorContext } = await import("../narrator-context");
const { settings } = await import("../../lib/settings");

const narratorId = "n-compact-model";
const originalSummaryModel = settings.agent.summaryModel;
const originalFollowsSession = settings.agent.summaryModelFollowsSession;
const originalDefaultModel = settings.agent.defaultModel;

beforeEach(() => {
	cleanDb(sqlite);
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({
			id: narratorId,
			type: "primary",
			inheritMode: "fresh",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(narratorMessages)
		.values({
			id: "m-compact-model",
			narratorId,
			role: "user",
			contentText: "History worth compacting",
			contentJson: [{ type: "text", text: "History worth compacting" }],
			createdAt: now,
		})
		.run();
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r-compact-model', ?, 'm-compact-model', 0)",
		[narratorId],
	);
	settings.agent.summaryModel = "provA:summary-only";
	settings.agent.summaryModelFollowsSession = false;
	settings.agent.defaultModel = "";
});

afterEach(() => {
	settings.agent.summaryModel = originalSummaryModel;
	settings.agent.summaryModelFollowsSession = originalFollowsSession;
	settings.agent.defaultModel = originalDefaultModel;
	mock.restore();
});

afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
	mock.module("../../websocket/narrator-ws", () => realNarratorWs);
	mock.module("../../db", () => realDbModule);
});

/** 压缩一次，返回它传给摘要生成的模型值。 */
async function compactWithSessionModel(sessionModel: string | null): Promise<string | undefined> {
	db.update(narrators).set({ model: sessionModel }).where(eq(narrators.id, narratorId)).run();
	const generate = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
		summary: "compacted",
	});
	await runCustomCompact(narratorId, "en");
	return generate.mock.calls[0]?.[4];
}

describe("compact model selection", () => {
	test("follows the summary model while the switch is off", async () => {
		expect(await compactWithSessionModel("provB:session-model")).toBe("provA:summary-only");
	});

	test("follows the session model once the switch is on", async () => {
		settings.agent.summaryModelFollowsSession = true;
		expect(await compactWithSessionModel("provB:session-model")).toBe("provB:session-model");
	});

	test("resolves an unset session model through __default__ when the switch is on", async () => {
		settings.agent.summaryModelFollowsSession = true;
		settings.agent.defaultModel = "provC:default-model";
		// 会话本身没有显式模型时存的是 __default__；开关必须让它跟着默认模型走，
		// 而不是悄悄用摘要模型。
		expect(await compactWithSessionModel(null)).toBe("provC:default-model");
	});
});
