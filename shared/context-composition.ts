export const CONTEXT_CATEGORIES = [
	"system",
	"summary",
	"toolDefinition",
	"user",
	"assistant",
	"reasoning",
	"toolCall",
	"toolResult",
	"attachment",
	"other",
] as const;
export type ContextCategory = (typeof CONTEXT_CATEGORIES)[number];
export interface ContextSegment {
	category: ContextCategory;
	chars: number;
	/** Write-time marker only; counts remain canonical on the tool row. */
	toolUseId?: string;
}
/** Persisted at content write time. Missing historical statistics always mean zero. */
export interface ContextCharStats {
	segments: ContextSegment[];
}
/** Small persistent summary; ordered pages live separately from this record. */
export interface ContextCharCache {
	generation: string;
	revision: string;
	pageCount: number;
	totalChars: number;
	totals: ContextSegment[];
	/** Request-specific fixed prefix projected over immutable base numeric pages. */
	fixedPrefix?: { previous: ContextSegment[]; current: ContextSegment[] };
}
export interface ContextComposition {
	generation: string | null;
	totalChars: number;
	totals: ContextSegment[];
	segments: ContextSegment[];
	nextCursor: string | null;
	pending: boolean;
	/** Latest occupancy snapshot recorded for this narrator, if any. */
	usage?: import("./context-usage").ContextUsageSnapshot | null;
}
export function safeCharacters(chars: number): number {
	return Number.isFinite(chars) ? Math.max(0, Math.trunc(chars)) : 0;
}
export function groupContextSegments(segments: readonly ContextSegment[]): ContextSegment[] {
	return CONTEXT_CATEGORIES.map((category) => ({
		category,
		chars: segments.reduce(
			(sum, segment) => sum + (segment.category === category ? safeCharacters(segment.chars) : 0),
			0,
		),
	}));
}
export function contextCharacterPercent(chars: number, totalChars: number): number {
	return totalChars > 0 ? (safeCharacters(chars) / totalChars) * 100 : 0;
}
export function emptyContextComposition(pending = false): ContextComposition {
	return {
		generation: null,
		totalChars: 0,
		totals: groupContextSegments([]),
		segments: [],
		nextCursor: null,
		pending,
	};
}

/**
 * One row in the context viewer's detail list: the specific message or tool call
 * that contributed characters to a category.
 *
 * `messageId` is null when the source could not be identified — the request-pinned
 * classification walks the wire body and has no message identity, and tool-definition
 * rows have no single owning message at all. A null id means "nothing to jump to",
 * never "jump to the nearest thing".
 */
export interface ContextDetailRow {
	/** Stable within a response; the client's React key. */
	key: string;
	category: ContextCategory;
	chars: number;
	messageId: string | null;
	/** Present for tool rows; the tool's model-facing name. */
	toolName?: string;
	/** Bounded preview of the model-visible text. Absent when there is no text to show. */
	preview?: string;
	/** Whether `preview` was cut short by the response budget. */
	previewTruncated?: boolean;
}

/**
 * Why the rows look the way they do. The viewer must not present an approximation as
 * if it were a per-message measurement, so the reason travels with the data.
 */
export type ContextDetailSource =
	/** Per-message history projection; rows carry real message ids and can be jumped to. */
	| "history"
	/** Request-pinned classification; contiguous segments only, no message identity. */
	| "request"
	/** Read from the live session's in-memory report. */
	| "runtime"
	/** Nothing to show: no classification yet, or no live session for runtime-only data. */
	| "unavailable";

export interface ContextDetailPage {
	category: ContextCategory;
	source: ContextDetailSource;
	rows: ContextDetailRow[];
	nextCursor: string | null;
	/**
	 * The page stopped at a row or scan ceiling, so `nextCursor` is set even though the
	 * category continues past what is shown.
	 */
	truncated: boolean;
	/**
	 * Per-row character counts are not available; only the aggregate on the bar is
	 * meaningful. Set for sources whose segments carry no message identity to attribute
	 * characters to.
	 */
	aggregateOnly: boolean;
}
