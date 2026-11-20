/**
 * Host-side handler for `narrator.importTranscript`.
 *
 * Writes historical messages verbatim, keeping their real role split. This exists because
 * `narrafork.narrator.send_message` can only append a `user` turn and always starts an
 * agent loop; a migrated conversation collapsed into one user message loses the role
 * structure that makes it readable and re-readable by a model.
 *
 * Shape follows `session-interchange/import.ts`, which is the established path for
 * writing history that already happened:
 *
 *  - rows are inserted directly rather than through the live persistence helpers, which
 *    broadcast, bump revisions and create execution evidence for a call about to run;
 *  - `createdAt` is an ISO-8601 string, produced by a strictly increasing clock seeded
 *    from the source timestamps so two rows in the same millisecond keep their order;
 *  - imported tool calls are marked as history (`executionIdentityVersion: 0`,
 *    `executionAttempt: 0`) so revert and attribution treat them as untracked legacy
 *    rows instead of trusting a boundary that was never captured;
 *  - refs claim their sequence through `claimNextRefSeq` inside
 *    `dbTransactionWithSeqFloor`, never by scanning for a max.
 *
 * The import never starts an agent loop: imported history cannot make a narrator act.
 */
import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { narratorMessageRefs, narratorMessages, narrators, narratorToolCalls } from "../db/schema";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { dbTransactionWithSeqFloor } from "./narrator-refs/seq-floor-tx";
import { claimNextRefSeq } from "./narrator-refs/seq-store";
import { narratorService } from "./narrator-service";

/** Rows per insert transaction; mirrors `IMPORT_BATCH_MESSAGES`. */
const BATCH_MESSAGES = 200;
/** Per-tool-output clamp, matching what live tools persist. */
const TOOL_OUTPUT_MAX_CHARS = 512 * 1024;
/** Per-text-block clamp. */
const BLOCK_MAX_CHARS = 1024 * 1024;

export interface TranscriptToolCallInput {
	name: string;
	input?: Record<string, unknown>;
	output?: string;
	ok?: boolean;
}

export interface TranscriptMessageInput {
	role: "user" | "assistant" | "system";
	text: string;
	/** Epoch milliseconds or ISO-8601; omit to let the clock assign one. */
	createdAt?: number | string;
	toolCalls?: TranscriptToolCallInput[];
}

export interface ImportTranscriptInput {
	narratorId: string;
	messages: TranscriptMessageInput[];
	source?: string;
	preserveTimestamps?: boolean;
}

export interface ImportTranscriptResult {
	narratorId: string;
	imported: number;
	toolCalls: number;
}

/** Strictly increasing clock seeded from source timestamps; see `ImportClock` upstream. */
class TranscriptClock {
	private last = 0;

	next(source: number | string | undefined): string {
		if (source === undefined || source === null || source === "") {
			this.last += 1;
			return new Date(this.last).toISOString();
		}
		const parsed = typeof source === "number" ? source : Date.parse(source);
		const candidate = Number.isFinite(parsed) ? parsed : this.last + 1;
		this.last = Math.max(candidate, this.last + 1);
		return new Date(this.last).toISOString();
	}
}

const clamp = (text: string, max: number): string =>
	text.length > max ? `${text.slice(0, max)}\n…[已截断，原文 ${text.length} 字]` : text;

/** Concatenate the text blocks; null when the message carries no prose (tool-only turn). */
function textOf(blocks: Array<Record<string, unknown>>): string | null {
	const parts = blocks
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => String(block.text));
	return parts.length ? parts.join("\n") : null;
}

interface PendingRow {
	message: typeof narratorMessages.$inferInsert;
	toolCalls: Array<typeof narratorToolCalls.$inferInsert>;
}

/** Build the message row plus one tool-call row per recorded call, in original order. */
function buildRow(
	input: TranscriptMessageInput,
	base: { id: string; narratorId: string; createdAt: string },
): PendingRow {
	const blocks: Array<Record<string, unknown>> = [];
	const toolCalls: Array<typeof narratorToolCalls.$inferInsert> = [];

	const text = clamp(String(input.text ?? ""), BLOCK_MAX_CHARS);
	if (text) blocks.push({ type: "text", text });

	for (const call of input.toolCalls ?? []) {
		const toolUseId = generateId();
		const callInput = call.input ?? {};
		// The block carries the call so the transcript renders through the normal tool
		// renderer; the row below carries the result so history rebuild sees it too.
		blocks.push({ type: "tool_use", id: toolUseId, name: call.name, input: callInput });
		toolCalls.push({
			id: generateId(),
			narratorId: base.narratorId,
			messageId: base.id,
			toolUseId,
			toolName: String(call.name).slice(0, 200),
			inputJson: callInput,
			outputJson: call.output === undefined ? null : clamp(String(call.output), TOOL_OUTPUT_MAX_CHARS),
			status: call.ok === false ? "fail" : "success",
			errorMessage: call.ok === false ? (call.output ? clamp(String(call.output), TOOL_OUTPUT_MAX_CHARS) : "Imported as failed") : null,
			// History, not an execution: no file-change evidence exists for these rows.
			executionAttempt: 0,
			executionIdentityVersion: 0,
			completedAt: base.createdAt,
			createdAt: base.createdAt,
		});
	}

	return {
		message: {
			...base,
			role: input.role,
			contentJson: blocks.length ? blocks : [{ type: "text", text: "" }],
			contentText: textOf(blocks),
		},
		toolCalls,
	};
}

function rowBytes(row: PendingRow): number {
	let bytes = JSON.stringify(row.message).length;
	for (const call of row.toolCalls) {
		bytes += JSON.stringify(call.inputJson ?? null).length;
	}
	return bytes;
}

function* batches(rows: PendingRow[]): Generator<PendingRow[]> {
	let batch: PendingRow[] = [];
	for (const row of rows) {
		if (batch.length >= BATCH_MESSAGES) {
			yield batch;
			batch = [];
		}
		batch.push(row);
	}
	if (batch.length) yield batch;
}

/**
 * Insert transcript rows.
 *
 * Every batch is its own transaction so a long import never blocks the main thread for
 * the whole set, and ref sequence numbers stay consistent through the seq-floor helper.
 */
export async function importTranscriptIntoNarrator(input: ImportTranscriptInput): Promise<ImportTranscriptResult> {
	const narratorId = String(input.narratorId);
	const clock = new TranscriptClock();

	const rows: PendingRow[] = input.messages.map((message) => {
		const createdAt = input.preserveTimestamps === false ? clock.next(undefined) : clock.next(message.createdAt);
		return buildRow(message, { id: generateId(), narratorId, createdAt });
	});

	if (rows.length === 0) return { narratorId, imported: 0, toolCalls: 0 };

	let toolCallCount = 0;
	let imported = 0;

	for (const batch of batches(rows)) {
		const bytes = batch.reduce((sum, row) => sum + rowBytes(row), 0);
		dbTransactionWithSeqFloor(narratorId, (tx) => {
			for (const row of batch) {
				tx.insert(narratorMessages).values(row.message).run();
				tx.insert(narratorMessageRefs)
					.values({
						id: generateId(),
						narratorId,
						messageId: row.message.id,
						seq: claimNextRefSeq(tx, narratorId),
						isCompact: 0,
					})
					.run();
				for (const call of row.toolCalls) {
					tx.insert(narratorToolCalls).values(call).run();
					toolCallCount += 1;
				}
				imported += 1;
			}
		});
		logger.debug("Imported transcript batch", { narratorId, rows: batch.length, bytes });
	}

	// Counters and the last-message marker, computed from what now exists so a retried
	// batch cannot double-count. Same subquery shape as `finalizeNarrator` upstream.
	const last = rows.at(-1)?.message.createdAt ?? null;
	db.update(narrators)
		.set({
			messageCount: sql`(SELECT count(*) FROM ${narratorMessageRefs} WHERE ${narratorMessageRefs.narratorId} = ${narratorId})`,
			lastMessageAt: last,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(narrators.id, narratorId))
		.run();

	logger.info("Plugin imported transcript", {
		narratorId,
		imported,
		toolCalls: toolCallCount,
		source: input.source ?? "",
	});

	return { narratorId, imported, toolCalls: toolCallCount };
}

/** Fail before touching rows when the narrator is gone, so callers get a clean error. */
export async function assertNarratorExists(narratorId: string): Promise<void> {
	// `getById` throws NotFoundError when absent; translate it into a plugin-facing code
	// so the RPC layer reports a meaningful error instead of an internal stack.
	try {
		await narratorService.getById(narratorId);
	} catch (error) {
		throw Object.assign(new Error(`没有这个会话：${narratorId}`), {
			code: "narrator_not_found",
			cause: error,
		});
	}
}

export async function handleImportTranscript(
	params: ImportTranscriptInput,
): Promise<ImportTranscriptResult> {
	await assertNarratorExists(params.narratorId);
	return importTranscriptIntoNarrator(params);
}
