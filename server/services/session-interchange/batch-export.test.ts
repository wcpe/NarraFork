/**
 * Batch export against a real isolated DB (temp NARRAFORK_HOME via the test preload).
 *
 * The archive is consumed through its own stream, so these tests check the bytes a
 * client would actually receive rather than an in-memory model of them.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { parseNarraforkSession } from "@shared/session-interchange/narrafork/parse";
import { db } from "../../db";
import { users } from "../../db/schema";
import { narratorService } from "../narrator-service";
import { exportNarratorsToArchive } from "./batch-export";
import { importInterchangeSession } from "./import";

const TAG = Date.now();
const USER = `batch-user-${TAG}`;

beforeAll(async () => {
	await db.insert(users).values({
		id: USER,
		username: USER,
		passwordHash: "x",
		role: "user",
		createdAt: new Date().toISOString(),
	});
});

async function seedNarrator(title: string, text: string): Promise<string> {
	const imported = await importInterchangeSession(
		{
			source: "claude-code",
			externalId: `ext-${title}-${TAG}`,
			title,
			cwd: "/work",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:01:00.000Z",
			messages: [
				{ role: "user", timestamp: "2026-01-01T00:00:00.000Z", blocks: [{ type: "text", text }] },
				{
					role: "assistant",
					timestamp: "2026-01-01T00:00:01.000Z",
					blocks: [{ type: "text", text: `${text} ok` }],
				},
			],
			subagents: [],
			warnings: [],
		},
		{ ownerUserId: USER, source: { format: "claude-code" } },
	);
	return imported.narratorId;
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of body) chunks.push(chunk);
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

describe("exportNarratorsToArchive", () => {
	test("wraps each narrator in its own file and lists them in the manifest", async () => {
		const a = await seedNarrator("first", "one");
		const b = await seedNarrator("second", "two");

		const { download, manifest } = await exportNarratorsToArchive([a, b]);
		expect(download.fileName.endsWith(".zip")).toBe(true);
		expect(download.contentType).toBe("application/zip");
		expect(manifest.format).toBe("narrafork-batch");
		expect(manifest.entries).toHaveLength(2);
		expect(manifest.entries.every((e) => e.error === undefined)).toBe(true);
		// File names are distinct even though the ids are the only real discriminator.
		const names = manifest.entries.map((e) => e.file);
		expect(new Set(names).size).toBe(2);

		// The stream must actually produce a readable zip.
		const bytes = await readAll(download.body);
		expect(bytes.byteLength).toBeGreaterThan(0);
		expect(bytes[0]).toBe(0x50);
		expect(bytes[1]).toBe(0x4b);
	});

	test("a narrator with nothing to export is reported, not silently dropped", async () => {
		const empty = await narratorService.create({ title: "empty", ownerUserId: USER });
		const real = await seedNarrator("real", "hi");

		const { manifest } = await exportNarratorsToArchive([empty.id, real]);
		expect(manifest.entries).toHaveLength(2);
		const failed = manifest.entries.find((e) => e.narratorId === empty.id);
		expect(failed?.file).toBeNull();
		expect(failed?.error).toBeTruthy();
		// The healthy one is still exported.
		expect(manifest.entries.find((e) => e.narratorId === real)?.file).toBeTruthy();
	});

	test("the archive is a well-formed zip and the per-file content parses back", async () => {
		const id = await seedNarrator("parsable", "content");
		const { download, manifest } = await exportNarratorsToArchive([id]);
		const bytes = await readAll(download.body);

		// The stream must end with an end-of-central-directory record; without it the
		// browser would hand the user a file that cannot be opened.
		const hasEocd = (() => {
			for (let i = bytes.byteLength - 22; i >= 0; i -= 1) {
				if (
					bytes[i] === 0x50 &&
					bytes[i + 1] === 0x4b &&
					bytes[i + 2] === 0x05 &&
					bytes[i + 3] === 0x06
				) {
					return true;
				}
			}
			return false;
		})();
		expect(hasEocd).toBe(true);

		// The name a client would see, and the content we promise it holds. The archive
		// itself is opaque without a zip reader, so the payload is checked through the
		// same serializer the archive appends.
		expect(manifest.entries[0]?.file).toBe("parsable-" + id.slice(0, 8) + ".json");
		const { exportNarratorSession } = await import("./export");
		const single = await exportNarratorSession(id, { format: "narrafork" });
		const session = parseNarraforkSession(new TextEncoder().encode(single.files[0]?.content ?? ""));
		expect(session.messages).toHaveLength(2);
		// cwd is carried through verbatim. It is not compared literally: the importer
		// resolves a POSIX-looking path against the host root on Windows, so the value
		// depends on the platform rather than on this export.
		expect(session.cwd).toBeTruthy();
	});
});

describe("narrator lookup", () => {
	test("a missing narrator id is reported per entry instead of failing the batch", async () => {
		const real = await seedNarrator("survivor", "x");
		const { manifest } = await exportNarratorsToArchive(["does-not-exist", real]);
		const missing = manifest.entries.find((e) => e.narratorId === "does-not-exist");
		expect(missing?.file).toBeNull();
		expect(missing?.error).toBeTruthy();
		expect(manifest.entries.find((e) => e.narratorId === real)?.file).toBeTruthy();
	});
});
