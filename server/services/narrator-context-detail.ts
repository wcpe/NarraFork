import type { Database } from "bun:sqlite";
import {
	type ContextCategory,
	type ContextDetailPage,
	type ContextDetailRow,
	safeCharacters,
} from "@shared/context-composition";
import { sqlite } from "../db";
import { AppError, NotFoundError } from "../lib/errors";
import { ownTurnPlacementOf } from "../lib/runtime-source";
import {
	type ContextHistoryEntry,
	readContextHistoryEntries,
	yieldContextReader,
} from "./context-composition-history";
import { activeNarrators } from "./narrator-session-state";

/**
 * Hard limits for the detail endpoint.
 *
 * Every one of these caps work the request can force, not a display preference: previews
 * are read on the main thread, so an unbounded page would block every other request.
 * Truncation is always reported (`previewTruncated`, `nextCursor`) rather than silent.
 */
export const CONTEXT_DETAIL_LIMITS = {
	/** Rows per page. Beyond this the response is mostly preview text. */
	pageRows: 128,
	/** UTF-16 characters of model-visible text per row. */
	previewChars: 200,
	/** History entries scanned while looking for rows to fill one page. */
	scanEntries: 4_096,
	/** Wall-clock budget for the whole request, matching request preparation. */
	budgetMs: 2_000,
} as const;

/** Categories whose characters come from messages, and so can be listed per message. */
const MESSAGE_CATEGORIES: ReadonlySet<string> = new Set([
	"summary",
	"user",
	"assistant",
	"toolCall",
	"toolResult",
	"attachment",
	"other",
]);

/** Categories backed by the live session's in-memory report, with no message identity. */
const RUNTIME_CATEGORIES: ReadonlySet<string> = new Set(["system", "toolDefinition"]);

export function isContextDetailCategory(value: string): value is ContextCategory {
	return MESSAGE_CATEGORIES.has(value) || RUNTIME_CATEGORIES.has(value);
}

function parseCursor(cursor: string | undefined): number | null {
	if (!cursor) return -1;
	if (cursor.length > 64 || !/^\d+$/.test(cursor)) return null;
	const afterSeq = Number(cursor);
	return Number.isSafeInteger(afterSeq) ? afterSeq : null;
}

type Profile = "primary" | "subagent";

/** Subagent variants carry their own transcript; a primary excludes child messages. */
export function contextProfileOf(type: string, variant: string): Profile {
	return type === "subagent" || variant.startsWith("subagent:") ? "subagent" : "primary";
}

/**
 * The rows behind one context category.
 *
 * Deliberately does not build a second classification: it reads the same history
 * projection the character cache is built from and reports which messages carried each
 * category, so the numbers here and the numbers on the bar share one source.
 */
export async function getNarratorContextDetail(
	narratorId: string,
	category: string,
	cursor: string | undefined,
	signal?: AbortSignal,
): Promise<ContextDetailPage> {
	return createContextDetailService(sqlite).get(narratorId, category, cursor, signal);
}

/**
 * Dependency-injected core, so tests run against a disposable in-memory schema instead
 * of the user's database (matching `createContextCharacterService`).
 */
export function createContextDetailService(database: Database) {
	const readMeta = (narratorId: string) =>
		database
			.query<{ type: string; variant: string; runtimeRegistrationJson: string | null }, [string]>(
				'SELECT type, variant, runtime_registration_json AS "runtimeRegistrationJson" FROM narrators WHERE id = ?',
			)
			.get(narratorId);

	return {
		async get(
			narratorId: string,
			category: string,
			cursor: string | undefined,
			signal?: AbortSignal,
		): Promise<ContextDetailPage> {
			if (!isContextDetailCategory(category))
				throw new AppError("Unknown context category", 400, "INVALID_CONTEXT_CATEGORY");
			const afterSeq = parseCursor(cursor);
			if (afterSeq === null)
				throw new AppError("Invalid context cursor", 400, "INVALID_CONTEXT_CURSOR");

			const meta = readMeta(narratorId);
			if (!meta) throw new NotFoundError("Narrator", narratorId);

			if (RUNTIME_CATEGORIES.has(category)) return runtimeDetail(narratorId, category);

			const deadline = performance.now() + CONTEXT_DETAIL_LIMITS.budgetMs;
			const check = () => {
				signal?.throwIfAborted();
				if (performance.now() >= deadline)
					throw new AppError("Context detail budget exceeded", 503, "CONTEXT_DETAIL_BUDGET");
			};

			const collected: Array<{ entry: ContextHistoryEntry; chars: number; toolUseId?: string }> =
				[];
			let scanned = 0;
			let lastSeq = afterSeq;
			/** Rows found after the page filled; their existence is what makes a cursor necessary. */
			let overflowed = false;
			/** The reader ran out of entries (as opposed to us stopping first). */
			let drained = true;
			try {
				for await (const entry of readContextHistoryEntries(database, narratorId, {
					topLevelToolUseId: ownTurnPlacementOf({
						// 裸 SQL 不经 Drizzle 的 json 模式，注册列要自己解回对象。
						runtimeRegistrationJson: meta.runtimeRegistrationJson
							? JSON.parse(meta.runtimeRegistrationJson)
							: null,
					}),
					check,
					afterSeq,
					// The only consumer that wants tool identity: a detail row has to name the
					// tool that contributed the characters.
					markers: true,
				})) {
					// Only advance the cursor to an entry we fully consumed AND kept rows from.
					// A cursor must always move forward, so it is set after the loop.
					scanned++;
					for (const segment of entry.segments) {
						if (segment.category !== category) continue;
						const chars = safeCharacters(segment.chars);
						if (!chars) continue;
						if (collected.length >= CONTEXT_DETAIL_LIMITS.pageRows) {
							// The page is full and this row exists: stop here rather than
							// dropping it, so the cursor continues from the last kept entry.
							overflowed = true;
							drained = false;
							break;
						}
						collected.push({ entry, chars, toolUseId: segment.toolUseId });
					}
					if (overflowed) break;
					lastSeq = entry.seq;
					await yieldContextReader();
					if (scanned >= CONTEXT_DETAIL_LIMITS.scanEntries) {
						drained = false;
						break;
					}
					check();
				}
			} catch (error) {
				if (error instanceof AppError) throw error;
				// An aborted read is the caller leaving, not a server fault.
				signal?.throwIfAborted();
				throw new AppError("Context detail read failed", 500, "CONTEXT_DETAIL_FAILED");
			}
			const truncated = !drained;

			const previews = readPreviews(
				database,
				collected.map((item) => item.entry.messageId),
			);
			const toolNames = readToolNames(
				database,
				collected.flatMap((item) => (item.toolUseId ? [item.toolUseId] : [])),
			);
			const rows: ContextDetailRow[] = collected.map((item, index) => {
				const preview = previews.get(item.entry.messageId);
				const toolName = item.toolUseId ? toolNames.get(item.toolUseId) : undefined;
				return {
					key: `${item.entry.messageId}:${item.entry.seq}:${index}`,
					category: category as ContextCategory,
					chars: item.chars,
					messageId: item.entry.messageId,
					...(toolName ? { toolName } : {}),
					...(preview
						? { preview: preview.text, ...(preview.truncated ? { previewTruncated: true } : {}) }
						: {}),
				};
			});
			return {
				category: category as ContextCategory,
				source: "history",
				rows,
				nextCursor: truncated ? String(lastSeq) : null,
				truncated,
				aggregateOnly: false,
			};
		},
	};
}

/** Live-session report for the categories that have no owning message. */
function runtimeDetail(narratorId: string, category: ContextCategory): ContextDetailPage {
	const unavailable = (): ContextDetailPage => ({
		category,
		source: "unavailable",
		rows: [],
		nextCursor: null,
		truncated: false,
		aggregateOnly: true,
	});
	const active = activeNarrators.get(narratorId);
	if (!active) return unavailable();

	if (category === "system") {
		const prompt = active._contextSystemPrompt;
		if (!prompt) return unavailable();
		// One row for the whole prompt: it is a single artifact, and splitting it would
		// invent boundaries the model never saw.
		return {
			category,
			source: "runtime",
			rows: [
				{
					key: "system-prompt",
					category,
					chars: prompt.length,
					messageId: null,
					preview: prompt.slice(0, CONTEXT_DETAIL_LIMITS.previewChars),
					...(prompt.length > CONTEXT_DETAIL_LIMITS.previewChars ? { previewTruncated: true } : {}),
				},
			],
			nextCursor: null,
			truncated: false,
			aggregateOnly: false,
		};
	}

	const definitions = active._contextToolDefinitions ?? [];
	if (!definitions.length) return unavailable();
	const rows: ContextDetailRow[] = definitions.map((definition, index) => ({
		key: `tool-definition:${definition.name}:${index}`,
		category,
		chars: definition.chars,
		messageId: null,
		toolName: definition.name,
	}));
	return {
		category,
		source: "runtime",
		rows,
		nextCursor: null,
		truncated: false,
		// Measured with `measureSerializedCharacters`, which excludes the provider's
		// protocol wrapper, while the bar's aggregate walks the wire body. Close, never
		// exactly equal — the client labels these as definition sizes for that reason.
		aggregateOnly: false,
	};
}

/**
 * Bounded previews for a page of messages.
 *
 * One batched query, never one per row. `substr` keeps the read proportional to the page
 * rather than to message sizes, which is what lets this run inside the request budget.
 */
export function readPreviews(
	database: Database,
	messageIds: readonly string[],
): Map<string, { text: string; truncated: boolean }> {
	const unique = [...new Set(messageIds)];
	const result = new Map<string, { text: string; truncated: boolean }>();
	if (!unique.length) return result;
	const limit = CONTEXT_DETAIL_LIMITS.previewChars;
	const rows = database
		.query<{ id: string; text: string | null; truncated: number }, (string | number)[]>(
			`SELECT id, substr(content_text, 1, ?) AS text,
			 CASE WHEN length(COALESCE(content_text, '')) > ? THEN 1 ELSE 0 END AS truncated
			 FROM narrator_messages WHERE id IN (${unique.map(() => "?").join(",")})`,
		)
		.all(limit, limit, ...unique);
	for (const row of rows) {
		// A message with no model-visible text gets no preview entry at all; the client
		// renders its own label rather than an empty line.
		if (!row.text) continue;
		result.set(row.id, { text: row.text, truncated: row.truncated === 1 });
	}
	return result;
}

/**
 * Tool names for the tool rows on a page, keyed by `toolUseId`.
 *
 * Batch with one query: a page can hold a hundred tool rows, and one lookup each would
 * put a hundred prepared statements on the main thread inside the request budget.
 */
export function readToolNames(
	database: Database,
	toolUseIds: readonly string[],
): Map<string, string> {
	const unique = [...new Set(toolUseIds)];
	const result = new Map<string, string>();
	if (!unique.length) return result;
	const rows = database
		.query<{ toolUseId: string; toolName: string }, string[]>(
			`SELECT tool_use_id AS toolUseId, tool_name AS toolName FROM narrator_tool_calls
			 WHERE tool_use_id IN (${unique.map(() => "?").join(",")})
			 ORDER BY tool_use_id, execution_attempt DESC, created_at DESC, id DESC`,
		)
		.all(...unique);
	// Newest attempt wins; earlier attempts of the same call must not overwrite it.
	for (const row of rows) if (!result.has(row.toolUseId)) result.set(row.toolUseId, row.toolName);
	return result;
}
