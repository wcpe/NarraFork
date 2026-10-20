/**
 * Batch export: several narrators into one streamed archive.
 *
 * Lives apart from `export.ts` because it needs `sinks.ts` (the archive writer) while
 * `sinks.ts` already imports the download types; keeping the batch direction here
 * avoids a cycle between the two.
 */
import type { InterchangeSession } from "@shared/session-interchange/model";
import { narratorToInterchange, serializeForNarrafork } from "./export";
import {
	type BatchFile,
	type BatchManifest,
	type BatchManifestEntry,
	buildBatchArchive,
	type SessionDownload,
} from "./sinks";

/**
 * Export several narrators into one batch archive.
 *
 * Each narrator is exported and serialized before the next one starts: the archive
 * is streamed, so peak memory is one transcript, not the whole selection. A narrator
 * that fails is recorded in the manifest with its error and the batch continues —
 * one oversized session must not make the other nine unexportable.
 */
export async function exportNarratorsToArchive(
	narratorIds: readonly string[],
	options: { now?: Date; signal?: AbortSignal } = {},
): Promise<{ download: SessionDownload; manifest: BatchManifest }> {
	const now = options.now ?? new Date();
	const entries: BatchManifestEntry[] = [];
	const pending: BatchFile[] = [];
	const usedNames = new Set<string>();

	for (const narratorId of narratorIds) {
		options.signal?.throwIfAborted();
		try {
			const session = await narratorToInterchange(narratorId, options.signal);
			const serialized = serializeForNarrafork(session, { format: "narrafork" }, now);
			const file = uniqueArchiveName(session, narratorId, usedNames);
			const content = serialized.files[0]?.content ?? "";
			pending.push({ name: file, content });
			entries.push({
				narratorId,
				title: session.title ?? null,
				file,
				messageCount: session.messages.length,
				warnings: serialized.warnings,
			});
		} catch (error) {
			if (options.signal?.aborted) throw error;
			entries.push({
				narratorId,
				title: null,
				file: null,
				messageCount: 0,
				warnings: [],
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const manifest: BatchManifest = {
		format: "narrafork-batch",
		version: 1,
		exportedAt: now.toISOString(),
		entries,
	};
	const files = (async function* drain() {
		for (const file of pending) yield file;
	})();
	return {
		download: buildBatchArchive({
			baseName: `narrafork-sessions-${now.toISOString().slice(0, 10)}`,
			manifest,
			files,
		}),
		manifest,
	};
}

/**
 * File name inside the archive. Titles are user text and two narrators may share
 * one, so the id suffix is what actually keeps the entries distinct.
 */
function uniqueArchiveName(
	session: InterchangeSession,
	narratorId: string,
	used: Set<string>,
): string {
	const base =
		(session.title ?? "")
			.normalize("NFKC")
			.replace(/[^\p{L}\p{N}._-]+/gu, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60) || "narrator";
	let name = `${base}-${narratorId.slice(0, 8)}.json`;
	let counter = 2;
	while (used.has(name)) {
		name = `${base}-${narratorId.slice(0, 8)}-${counter}.json`;
		counter += 1;
	}
	used.add(name);
	return name;
}
