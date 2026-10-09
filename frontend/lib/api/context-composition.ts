import type {
	ContextCategory,
	ContextComposition,
	ContextDetailPage,
} from "@shared/context-composition";
import { request } from "./client";

export function getContextComposition(narratorId: string, signal?: AbortSignal) {
	return request<ContextComposition>(
		`/narrators/${encodeURIComponent(narratorId)}/context-composition`,
		{
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000),
			maxResponseBytes: 256 * 1024,
		},
	);
}

/**
 * The entries behind one context category.
 *
 * Same timeout and byte ceiling as the composition call: both read the same projection
 * under the same server budget, so a difference here would only make one of them look
 * like a hang.
 */
export function getNarratorContextDetail(
	narratorId: string,
	category: ContextCategory,
	signal?: AbortSignal,
	cursor?: string,
) {
	const query = new URLSearchParams({ category });
	if (cursor) query.set("cursor", cursor);
	return request<ContextDetailPage>(
		`/narrators/${encodeURIComponent(narratorId)}/context-detail?${query.toString()}`,
		{
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000),
			maxResponseBytes: 256 * 1024,
		},
	);
}
