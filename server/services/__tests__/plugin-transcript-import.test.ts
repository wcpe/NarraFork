/**
 * Transcript import for plugins (`narrator.importTranscript`).
 *
 * Covers the properties that make the method safe to expose to an external executor:
 * roles survive the round trip instead of collapsing into one user turn, tool calls land
 * in both the content blocks and the call table, the ref sequence stays contiguous and
 * monotonic, and the narrator counters end up consistent. It also pins the two refusals
 * that matter: an unknown narrator, and an empty message list.
 *
 * ISOLATION: the isolated database from `tests/preload.ts`; every case makes its own
 * narrator. Nothing runs a model.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../../db/schema";
import { generateId } from "../../lib/id";
import { assertNarratorExists, importTranscriptIntoNarrator } from "../plugin-transcript-import";

function makeNarrator(): string {
	const id = generateId();
	db.insert(narrators)
		.values({
			id,
			title: "transcript fixture",
			status: "idle",
			cwd: process.cwd(),
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		})
		.run();
	return id;
}

const messagesOf = (narratorId: string) =>
	db.select().from(narratorMessages).where(eq(narratorMessages.narratorId, narratorId)).all();

const callsOf = (narratorId: string) =>
	db
		.select()
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.narratorId, narratorId))
		// Insertion order is the only stable pairing; the table has no seq column, so
		// order by rowid to keep the assertion deterministic across runs.
		.orderBy(sql`rowid`)
		.all();

const refsOf = (narratorId: string) =>
	db.select().from(narratorMessageRefs).where(eq(narratorMessageRefs.narratorId, narratorId)).all();

describe("importTranscriptIntoNarrator", () => {
	beforeEach(() => {
		// Each case owns its narrator; nothing shared to reset.
	});

	test("keeps the real role split instead of collapsing into one user turn", async () => {
		const narratorId = makeNarrator();
		const result = await importTranscriptIntoNarrator({
			narratorId,
			messages: [
				{ role: "user", text: "第一条用户消息", createdAt: 1_700_000_000_000 },
				{ role: "assistant", text: "第一条助手回复", createdAt: 1_700_000_001_000 },
				{ role: "user", text: "第二条用户消息", createdAt: 1_700_000_002_000 },
			],
			preserveTimestamps: true,
		});

		expect(result.imported).toBe(3);
		expect(result.toolCalls).toBe(0);

		const rows = messagesOf(narratorId);
		expect(rows).toHaveLength(3);
		expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "user"]);
		expect(rows.map((row) => row.contentText)).toEqual([
			"第一条用户消息",
			"第一条助手回复",
			"第二条用户消息",
		]);
	});

	test("persists tool calls into both the content block and the call table", async () => {
		const narratorId = makeNarrator();
		const result = await importTranscriptIntoNarrator({
			narratorId,
			messages: [
				{
					role: "assistant",
					text: "我来读一下文件",
					toolCalls: [
						{ name: "readFile", input: { path: "C:\\work\\a.ts" }, output: "12 行", ok: true },
						{ name: "exec", input: { cmd: "ls" }, output: "boom", ok: false },
					],
				},
			],
		});

		expect(result.toolCalls).toBe(2);

		const [row] = messagesOf(narratorId);
		const blocks = row.contentJson as Array<Record<string, unknown>>;
		expect(blocks[0]).toMatchObject({ type: "text", text: "我来读一下文件" });
		const toolBlocks = blocks.filter((block) => block.type === "tool_use");
		expect(toolBlocks).toHaveLength(2);
		expect(toolBlocks.map((block) => block.name)).toEqual(["readFile", "exec"]);

		const calls = callsOf(narratorId);
		expect(calls).toHaveLength(2);
		// Imported calls are history, not executions: no identity version, no attempt.
		expect(calls.every((call) => call.executionIdentityVersion === 0)).toBe(true);
		expect(calls.every((call) => call.executionAttempt === 0)).toBe(true);
		expect(calls.map((call) => call.status)).toEqual(["success", "fail"]);
		// The toolUseId on the block must match the call row so the UI can pair them.
		expect(toolBlocks.map((block) => block.id)).toEqual(calls.map((call) => call.toolUseId));
	});

	test("keeps ref sequence contiguous and monotonic", async () => {
		const narratorId = makeNarrator();
		await importTranscriptIntoNarrator({
			narratorId,
			messages: [
				{ role: "user", text: "a" },
				{ role: "assistant", text: "b" },
			],
		});
		await importTranscriptIntoNarrator({
			narratorId,
			messages: [{ role: "user", text: "c" }],
		});

		const seqs = refsOf(narratorId)
			.map((ref) => Number(ref.seq))
			.sort((a, b) => a - b);
		expect(seqs).toHaveLength(3);
		expect(new Set(seqs).size).toBe(3);
		// Contiguous: every step is exactly one apart.
		expect(seqs[1] - seqs[0]).toBe(1);
		expect(seqs[2] - seqs[1]).toBe(1);
	});

	test("orders rows by a strict clock even when sources share a millisecond", async () => {
		const narratorId = makeNarrator();
		await importTranscriptIntoNarrator({
			narratorId,
			messages: [
				{ role: "user", text: "same", createdAt: 1_700_000_000_000 },
				{ role: "assistant", text: "same", createdAt: 1_700_000_000_000 },
			],
			preserveTimestamps: true,
		});

		const stamps = messagesOf(narratorId)
			.map((row) => Date.parse(String(row.createdAt)))
			.sort((a, b) => a - b);
		expect(stamps[1]).toBeGreaterThan(stamps[0]);
	});

	test("reconciles the narrator counters after import", async () => {
		const narratorId = makeNarrator();
		await importTranscriptIntoNarrator({
			narratorId,
			messages: [
				{ role: "user", text: "x" },
				{ role: "assistant", text: "y" },
			],
		});

		const narrator = db.select().from(narrators).where(eq(narrators.id, narratorId)).get();
		expect(narrator?.messageCount).toBe(2);
		expect(narrator?.lastMessageAt).toBeTruthy();
	});

	test("imports nothing for an empty message list", async () => {
		const narratorId = makeNarrator();
		const result = await importTranscriptIntoNarrator({ narratorId, messages: [] });
		expect(result.imported).toBe(0);
		expect(messagesOf(narratorId)).toHaveLength(0);
	});

	test("refuses an unknown narrator", async () => {
		await expect(assertNarratorExists("does-not-exist")).rejects.toThrow();
	});

	test("accepts a known narrator", async () => {
		const narratorId = makeNarrator();
		await expect(assertNarratorExists(narratorId)).resolves.toBeUndefined();
	});
});
