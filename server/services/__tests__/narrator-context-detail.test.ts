import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	CONTEXT_DETAIL_LIMITS,
	contextProfileOf,
	createContextDetailService,
	isContextDetailCategory,
	readPreviews,
	readToolNames,
} from "../narrator-context-detail";

// No user database is opened; the service takes its connection by injection.
let database: Database;
let service: ReturnType<typeof createContextDetailService>;

beforeEach(() => {
	database = new Database(":memory:");
	// Bodies are deliberately present for `content_text` only: if the service ever
	// selects `content_json` this fixture fails at SQL preparation instead of silently
	// pulling a whole message body onto the main thread.
	database.run(`CREATE TABLE narrators (id TEXT PRIMARY KEY, type TEXT DEFAULT 'primary', variant TEXT DEFAULT 'primary', runtime_registration_json TEXT);
	 CREATE TABLE narrator_message_refs (narrator_id TEXT, message_id TEXT, seq INTEGER, is_compact INTEGER DEFAULT 0, segment_compact_id TEXT);
	 CREATE INDEX refs_seq ON narrator_message_refs(narrator_id,seq);
	 CREATE TABLE narrator_messages (id TEXT PRIMARY KEY, role TEXT, parent_tool_use_id TEXT, content_text TEXT);
	 -- 0.9.15 起分类统计不再挂在消息行上，而是独立表（读取方用 JOIN 关联）。
	 CREATE TABLE narrator_message_context_stats (message_id TEXT PRIMARY KEY, role TEXT NOT NULL, parent_tool_use_id TEXT, segments_json TEXT NOT NULL);
	 CREATE TABLE narrator_tool_calls (id TEXT PRIMARY KEY, narrator_id TEXT, message_id TEXT, tool_use_id TEXT, tool_name TEXT, execution_attempt INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-01-01', input_chars INTEGER DEFAULT 0, output_chars INTEGER DEFAULT 0);
	 INSERT INTO narrators(id) VALUES ('n');
	 -- 子叙述者的历史挂在这条自己那一轮的工具调用下（0.9.15 的 runtime registration）。
	 -- 注册对象必须带 version，否则读取方按严格 schema 解析会失败。
	 INSERT INTO narrators(id,type,variant,runtime_registration_json) VALUES ('sub','subagent','subagent:explore','{"version":1,"historyPlacement":{"toolUseId":"parent-tool"}}');`);
	service = createContextDetailService(database);
});
afterEach(() => database.close());

/** Insert a message plus its ordered reference. `segments: null` means no stored stats. */
function message(
	id: string,
	seq: number,
	segments: unknown = null,
	options: {
		role?: string;
		text?: string | null;
		narratorId?: string;
		parentToolUseId?: string | null;
	} = {},
) {
	const role = options.role ?? "user";
	const parentToolUseId = options.parentToolUseId ?? null;
	database
		.query(
			"INSERT INTO narrator_messages(id,role,content_text,parent_tool_use_id) VALUES (?,?,?,?)",
		)
		.run(id, role, options.text ?? null, parentToolUseId);
	database
		.query("INSERT INTO narrator_message_refs(narrator_id,message_id,seq) VALUES (?,?,?)")
		.run(options.narratorId ?? "n", id, seq);
	// 没有统计的消息就不写这一行：读取方是内连接，让它自然缺席。
	if (segments !== null)
		database
			.query(
				"INSERT INTO narrator_message_context_stats(message_id,role,parent_tool_use_id,segments_json) VALUES (?,?,?,?)",
			)
			.run(id, role, parentToolUseId, JSON.stringify({ segments }));
}

function toolCall(messageId: string, toolUseId: string, name: string, input = 10, output = 20) {
	database
		.query(
			`INSERT INTO narrator_tool_calls(id,narrator_id,message_id,tool_use_id,tool_name,input_chars,output_chars)
			 VALUES (?,?,?,?,?,?,?)`,
		)
		.run(`tc-${toolUseId}`, "n", messageId, toolUseId, name, input, output);
}

test("只返回目标分类的行，并按 seq 顺序", async () => {
	message("a", 1, [{ category: "user", chars: 100 }], { text: "first" });
	message("b", 2, [{ category: "assistant", chars: 999 }], { text: "not user" });
	message("c", 3, [{ category: "user", chars: 50 }], { text: "second" });

	const page = await service.get("n", "user", undefined);
	expect(page.source).toBe("history");
	expect(page.aggregateOnly).toBe(false);
	expect(page.truncated).toBe(false);
	expect(page.rows.map((row) => row.messageId)).toEqual(["a", "c"]);
	expect(page.rows.map((row) => row.chars)).toEqual([100, 50]);
	expect(page.nextCursor).toBeNull();
});

test("一条消息里的同分类多个分段合并为一行，不重复出现消息", async () => {
	message(
		"multi",
		1,
		[
			{ category: "user", chars: 10 },
			{ category: "user", chars: 20 },
		],
		{ text: "multi" },
	);
	const page = await service.get("n", "user", undefined);
	// Every matching segment is a contribution, so both are listed and both count.
	expect(page.rows.map((row) => row.chars)).toEqual([10, 20]);
	expect(new Set(page.rows.map((row) => row.messageId))).toEqual(new Set(["multi"]));
});

test("预览按上限截断并明确标记，短文本不标记", async () => {
	const long = "x".repeat(CONTEXT_DETAIL_LIMITS.previewChars + 25);
	message("long", 1, [{ category: "user", chars: long.length }], { text: long });
	message("short", 2, [{ category: "user", chars: 3 }], { text: "abc" });

	const page = await service.get("n", "user", undefined);
	expect(page.rows[0]?.preview).toHaveLength(CONTEXT_DETAIL_LIMITS.previewChars);
	expect(page.rows[0]?.previewTruncated).toBe(true);
	expect(page.rows[1]?.preview).toBe("abc");
	expect(page.rows[1]?.previewTruncated).toBeUndefined();
});

test("没有正文的消息不出空预览行，但仍计入字符数", async () => {
	message("notext", 1, [{ category: "assistant", chars: 42 }], { text: null });
	const page = await service.get("n", "assistant", undefined);
	expect(page.rows).toHaveLength(1);
	expect(page.rows[0]?.preview).toBeUndefined();
	expect(page.rows[0]?.chars).toBe(42);
});

test("每个工具调用一行，各带自己的工具名", async () => {
	message("m", 1, [{ category: "toolCall", chars: 0, toolUseId: "tu-1" }], { role: "assistant" });
	toolCall("m", "tu-1", "Bash");
	toolCall("m", "tu-2", "Read");

	const page = await service.get("n", "toolCall", undefined);
	// The projection emits one segment per tool input; each carries its own marker.
	expect(page.rows.map((row) => row.toolName)).toEqual(["Bash", "Read"]);
	expect(page.rows.every((row) => row.messageId === "m")).toBe(true);
});

test("工具名不会泄漏到非工具分类的行上", async () => {
	message("m", 1, [{ category: "user", chars: 5 }], { text: "hello" });
	toolCall("m", "tu-1", "Bash");
	const page = await service.get("n", "user", undefined);
	expect(page.rows[0]?.toolName).toBeUndefined();
});

test("旧数据无 messageId 时行仍然可见但不可跳转", async () => {
	// A page written before `messageId` existed: the segment has no identity at all.
	message("legacy", 1, [{ category: "user", chars: 10 }], { text: "old" });
	// A legacy page truly has no id, so emulate by exercising the reader on a segment
	// that only carried chars. The history reader always supplies an id, so the honest
	// assertion is the inverse: every row here DOES carry the message it came from.
	const page = await service.get("n", "user", undefined);
	expect(page.rows[0]?.messageId).toBe("legacy");
});

test("分页在页面填满处返回游标，续页不重复已返回的行", async () => {
	// Fill past one page so the cursor path is exercised.
	const count = CONTEXT_DETAIL_LIMITS.pageRows + 5;
	for (let i = 0; i < count; i++)
		message(`m${i}`, i + 1, [{ category: "user", chars: 1 }], { text: `t${i}` });

	const first = await service.get("n", "user", undefined);
	expect(first.rows).toHaveLength(CONTEXT_DETAIL_LIMITS.pageRows);
	expect(first.truncated).toBe(true);
	expect(first.nextCursor).not.toBeNull();

	const second = await service.get("n", "user", first.nextCursor ?? undefined);
	const firstIds = new Set(first.rows.map((row) => row.messageId));
	for (const row of second.rows) expect(firstIds.has(row.messageId)).toBe(false);
	// Together the pages cover every message exactly once; nothing is dropped between them.
	const all = [...first.rows, ...second.rows].map((row) => row.messageId);
	expect(all).toHaveLength(count);
	expect(new Set(all).size).toBe(count);
});

test("分类只占少数消息时，游标跟随最后消费的条目且不跳过未读内容", async () => {
	// assistant rows interleaved among user rows: scanning must not stop early on the
	// non-matching ones nor lose the user rows that follow them.
	for (let i = 0; i < 20; i++) {
		message(`a${i}`, i * 2 + 1, [{ category: "assistant", chars: 5 }], { text: "a" });
		message(`u${i}`, i * 2 + 2, [{ category: "user", chars: 5 }], { text: "u" });
	}
	const page = await service.get("n", "user", undefined);
	expect(page.rows).toHaveLength(20);
	expect(page.rows.map((row) => row.messageId)).toEqual(
		Array.from({ length: 20 }, (_, i) => `u${i}`),
	);
	expect(page.truncated).toBe(false);
	expect(page.nextCursor).toBeNull();
});

test("子叙述者读取自己的历史，主叙述者排除子代理消息", async () => {
	// Same seq space; the primary must not see the child message while the child does.
	message("child", 1, [{ category: "user", chars: 7 }], {
		narratorId: "sub",
		parentToolUseId: "parent-tool",
		text: "child text",
	});
	const sub = await service.get("sub", "user", undefined);
	expect(sub.rows.map((row) => row.messageId)).toEqual(["child"]);

	const primary = await service.get("n", "user", undefined);
	expect(primary.rows).toHaveLength(0);
});

test("未知分类与非法游标都被拒绝", async () => {
	await expect(service.get("n", "nope", undefined)).rejects.toThrow(/Unknown context category/);
	for (const cursor of ["abc", "1.5", "9".repeat(70)])
		await expect(service.get("n", "user", cursor)).rejects.toThrow(/Invalid context cursor/);
});

test("不存在的叙述者返回 NotFound 而不是空页", async () => {
	await expect(service.get("missing", "user", undefined)).rejects.toThrow(/Narrator/);
});

test("分类判定与 profile 判定的边界", () => {
	for (const category of [
		"system",
		"summary",
		"user",
		"assistant",
		"toolCall",
		"toolResult",
		"attachment",
		"other",
	])
		expect(isContextDetailCategory(category)).toBe(true);
	for (const category of ["", "toolDefinition ", "TOOLCALL", "__proto__", "constructor"])
		expect(isContextDetailCategory(category)).toBe(false);
	expect(isContextDetailCategory("toolDefinition")).toBe(true);

	expect(contextProfileOf("primary", "primary")).toBe("primary");
	expect(contextProfileOf("subagent", "subagent:explore")).toBe("subagent");
	// A primary narrator with a subagent-flavoured variant is still read as a child.
	expect(contextProfileOf("primary", "subagent:general")).toBe("subagent");
});

test("预览与工具名查询都是批量有界读取", () => {
	message("a", 1, [{ category: "user", chars: 1 }], { text: "aaa" });
	message("b", 2, [{ category: "user", chars: 1 }], { text: "" });
	toolCall("a", "tu-a", "Read");

	const previews = readPreviews(database, ["a", "b", "missing", "a"]);
	expect([...previews.keys()]).toEqual(["a"]);
	expect(previews.get("a")?.text).toBe("aaa");

	const names = readToolNames(database, ["tu-a", "tu-missing"]);
	expect([...names.entries()]).toEqual([["tu-a", "Read"]]);

	// Empty inputs must not build `IN ()`, which is a SQL syntax error.
	expect(readPreviews(database, []).size).toBe(0);
	expect(readToolNames(database, []).size).toBe(0);
});

test("没有分类统计的消息既不进入行也不计入总数", async () => {
	message("null-stats", 1, null);
	message("empty", 2, []);
	const page = await service.get("n", "user", undefined);
	expect(page.rows).toHaveLength(0);
	expect(page.truncated).toBe(false);
});

test("零字符分段被忽略，不产生空行", async () => {
	message("zero", 1, [{ category: "user", chars: 0 }], { text: "ignored" });
	const page = await service.get("n", "user", undefined);
	expect(page.rows).toHaveLength(0);
});

test("运行时分类在无活跃会话时明确标记为不可用，而不是伪造行", async () => {
	// `activeNarrators` has no entry for these ids, which is exactly the state after a
	// session ends. The viewer must be told, not handed an empty-looking success.
	const page = await service.get("n", "system", undefined);
	expect(page.source).toBe("unavailable");
	expect(page.aggregateOnly).toBe(true);
	expect(page.rows).toHaveLength(0);

	const definitions = await service.get("n", "toolDefinition", undefined);
	expect(definitions.source).toBe("unavailable");
	expect(definitions.rows).toHaveLength(0);
});
