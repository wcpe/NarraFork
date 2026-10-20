import {
	type InterchangeAssistantBlock,
	type InterchangeMessage,
	type InterchangeSession,
	type InterchangeSpecFile,
	type InterchangeSubagent,
	type InterchangeUserBlock,
	WarningCollector,
} from "../model";

/** Must match the writer's constant; the pair is the only thing tying the two sides. */
export const NARRAFORK_SESSION_FORMAT = "narrafork-session";
export const NARRAFORK_SESSION_VERSION = 1;

/** Hard ceiling so a hand-edited or hostile file cannot exhaust memory before validation. */
const MAX_JSON_BYTES = 256 * 1024 * 1024;
const MAX_MESSAGES = 200_000;
const MAX_SUBAGENTS = 2_000;
const MAX_BLOCKS_PER_MESSAGE = 5_000;

type Json = unknown;

/**
 * Reject the whole file rather than guessing. A half-understood transcript would
 * import with silently missing turns, which is worse than refusing it.
 *
 * A plain `Error` keeps this module free of server imports; the route wraps it into
 * the HTTP error type.
 */
function fail(message: string): never {
	throw new Error(`Invalid NarraFork session file: ${message}`);
}

function asRecord(value: Json, where: string): Record<string, Json> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		fail(`${where} must be an object`);
	return value as Record<string, Json>;
}

function asArray(value: Json, where: string, max: number): Json[] {
	if (!Array.isArray(value)) fail(`${where} must be an array`);
	if (value.length > max) fail(`${where} exceeds ${max} entries`);
	return value;
}

function asString(value: Json, where: string): string {
	if (typeof value !== "string") fail(`${where} must be a string`);
	return value;
}

function optionalString(value: Json, where: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	return asString(value, where);
}

function asBoolean(value: Json, where: string): boolean {
	if (typeof value !== "boolean") fail(`${where} must be a boolean`);
	return value;
}

function asBlocks(
	value: Json,
	where: string,
	role: "user" | "assistant",
): Array<InterchangeUserBlock | InterchangeAssistantBlock> {
	const rows = asArray(value, where, MAX_BLOCKS_PER_MESSAGE);
	return rows.map((raw, index) => {
		const block = asRecord(raw, `${where}[${index}]`);
		const type = asString(block.type, `${where}[${index}].type`);
		if (type === "text") {
			return { type: "text", text: asString(block.text, `${where}[${index}].text`) };
		}
		if (type === "image") {
			// Images are user-side on every provider this instance talks to; an image
			// inside an assistant turn would be rejected downstream, so refuse it here
			// rather than importing a transcript the loop cannot replay.
			if (role !== "user") fail(`${where}[${index}] puts an image in an assistant turn`);
			return {
				type: "image",
				mediaType: asString(block.mediaType, `${where}[${index}].mediaType`),
				data: asString(block.data, `${where}[${index}].data`),
			};
		}
		if (type === "reasoning") {
			if (role !== "assistant") fail(`${where}[${index}] puts reasoning in a user turn`);
			const signature = block.signature;
			return {
				type: "reasoning",
				text: asString(block.text, `${where}[${index}].text`),
				...(signature === undefined || signature === null
					? {}
					: (() => {
							const sig = asRecord(signature, `${where}[${index}].signature`);
							const provider = asString(sig.provider, `${where}[${index}].signature.provider`);
							if (provider !== "anthropic" && provider !== "openai") {
								fail(`${where}[${index}].signature.provider must be anthropic or openai`);
							}
							const official = sig.officialAnthropic;
							return {
								signature: {
									provider,
									value: asString(sig.value, `${where}[${index}].signature.value`),
									...(official === undefined || official === null
										? {}
										: {
												officialAnthropic: asBoolean(
													official,
													`${where}[${index}].signature.officialAnthropic`,
												),
											}),
								},
							};
						})()),
			};
		}
		if (type === "tool_use") {
			if (role !== "assistant") fail(`${where}[${index}] puts a tool_use in a user turn`);
			const input = asRecord(block.input ?? {}, `${where}[${index}].input`);
			const subagentRef = optionalString(block.subagentRef, `${where}[${index}].subagentRef`);
			return {
				type: "tool_use",
				id: asString(block.id, `${where}[${index}].id`),
				name: asString(block.name, `${where}[${index}].name`),
				input,
				...(subagentRef === undefined ? {} : { subagentRef }),
			};
		}
		return fail(`${where}[${index}] has unknown block type ${type}`);
	});
}

function asMessages(value: Json, where: string): InterchangeMessage[] {
	const rows = asArray(value, where, MAX_MESSAGES);
	return rows.map((raw, index) => {
		const here = `${where}[${index}]`;
		const message = asRecord(raw, here);
		const role = asString(message.role, `${here}.role`);
		const timestamp = asString(message.timestamp, `${here}.timestamp`);
		switch (role) {
			case "user":
				return {
					role: "user",
					timestamp,
					blocks: asBlocks(message.blocks, `${here}.blocks`, "user") as InterchangeUserBlock[],
				};
			case "assistant": {
				const model = optionalString(message.model, `${here}.model`);
				return {
					role: "assistant",
					timestamp,
					...(model === undefined ? {} : { model }),
					blocks: asBlocks(
						message.blocks,
						`${here}.blocks`,
						"assistant",
					) as InterchangeAssistantBlock[],
				};
			}
			case "tool_result": {
				const output = message.output;
				const decodedOutput =
					typeof output === "string"
						? output
						: (asBlocks(output, `${here}.output`, "user") as InterchangeUserBlock[]);
				return {
					role: "tool_result",
					timestamp,
					toolUseId: asString(message.toolUseId, `${here}.toolUseId`),
					output: decodedOutput,
					isError: asBoolean(message.isError, `${here}.isError`),
				};
			}
			case "compact":
				return {
					role: "compact",
					timestamp,
					summary: asString(message.summary, `${here}.summary`),
				};
			default:
				return fail(`${here}.role is unknown: ${role}`);
		}
	});
}

function asSubagents(value: Json, where: string): InterchangeSubagent[] {
	if (value === undefined || value === null) return [];
	const rows = asArray(value, where, MAX_SUBAGENTS);
	return rows.map((raw, index) => {
		const here = `${where}[${index}]`;
		const sub = asRecord(raw, here);
		const subagentType = optionalString(sub.subagentType, `${here}.subagentType`);
		const title = optionalString(sub.title, `${here}.title`);
		return {
			ref: asString(sub.ref, `${here}.ref`),
			parentToolUseId: asString(sub.parentToolUseId, `${here}.parentToolUseId`),
			...(subagentType === undefined ? {} : { subagentType }),
			...(title === undefined ? {} : { title }),
			messages: asMessages(sub.messages, `${here}.messages`),
		};
	});
}

/**
 * Parse this instance's own export back into the interchange model.
 *
 * Deliberately strict: a file that fails any check is rejected whole, because a
 * partially understood transcript would silently import with missing turns.
 */
export function parseNarraforkSession(bytes: Uint8Array): InterchangeSession {
	if (bytes.byteLength > MAX_JSON_BYTES) fail(`file exceeds ${MAX_JSON_BYTES} bytes`);
	let decoded: Json;
	try {
		decoded = JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		fail(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	const root = asRecord(decoded, "root");
	if (asString(root.format, "format") !== NARRAFORK_SESSION_FORMAT) {
		fail(`format must be "${NARRAFORK_SESSION_FORMAT}"`);
	}
	const version = root.version;
	if (typeof version !== "number" || !Number.isInteger(version)) fail("version must be an integer");
	if (version > NARRAFORK_SESSION_VERSION) {
		fail(
			`version ${version} is newer than this instance understands (${NARRAFORK_SESSION_VERSION})`,
		);
	}

	const session = asRecord(root.session, "session");
	const warnings = new WarningCollector();
	const externalId = asString(session.externalId, "session.externalId");
	const createdAt = asString(session.createdAt, "session.createdAt");
	const updatedAt = asString(session.updatedAt, "session.updatedAt");
	const title = optionalString(session.title, "session.title");
	const cwd = optionalString(session.cwd, "session.cwd");
	const model = optionalString(session.model, "session.model");
	const gitBranch = optionalString(session.gitBranch, "session.gitBranch");

	return {
		// The file's own `source` is meaningless on import: it says what produced the
		// file, and the only thing an imported narrator records is the `imported` trait.
		source: "narrafork",
		externalId,
		...(title === undefined ? {} : { title }),
		...(cwd === undefined ? {} : { cwd }),
		...(gitBranch === undefined ? {} : { gitBranch }),
		...(model === undefined ? {} : { model }),
		createdAt,
		updatedAt,
		messages: asMessages(session.messages, "session.messages"),
		subagents: asSubagents(session.subagents, "session.subagents"),
		...asSpecFiles(session.specFiles),
		warnings: warnings.list(),
	};
}

/** Bound on how much spec content one file may add; a namespace is small by design. */
const MAX_SPEC_FILES = 500;
const MAX_SPEC_FILE_CHARS = 4 * 1024 * 1024;

/**
 * Read the optional `specFiles` array.
 *
 * A malformed entry is rejected rather than skipped: these paths are written back
 * through the ordinary spec file writer, so one bad path would either fail midway
 * through an import or land somewhere the exporter never meant.
 */
function asSpecFiles(value: Json): { specFiles?: InterchangeSpecFile[] } {
	if (value === undefined || value === null) return {};
	const rows = asArray(value, "session.specFiles", MAX_SPEC_FILES);
	const files = rows.map((raw, index) => {
		const here = `session.specFiles[${index}]`;
		const file = asRecord(raw, here);
		const content = asString(file.content, `${here}.content`);
		if (content.length > MAX_SPEC_FILE_CHARS) {
			fail(`${here}.content exceeds ${MAX_SPEC_FILE_CHARS} characters`);
		}
		const path = asString(file.path, `${here}.path`);
		if (!path || path.startsWith("/") || path.includes("..")) {
			fail(`${here}.path must be a namespace-relative path`);
		}
		return { path, content };
	});
	return files.length > 0 ? { specFiles: files } : {};
}
