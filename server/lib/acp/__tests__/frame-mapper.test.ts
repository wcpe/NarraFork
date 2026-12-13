/**
 * ACP 帧映射与传输层的单元测试。
 *
 * 断言的重点不是"字段等于某个字面量"，而是"输出符合官方 schema"：
 * schema 是这条链路唯一的权威依据，字段名或包装层的偏差只有它能发现。
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildError, buildResult, createStdioTransport } from "../transport";
import { frameToUpdates, toolKindOf, toolTitle } from "../frame-mapper";
import { ACP_ERROR, ACP_PROTOCOL_VERSION } from "../protocol";
import { PassThrough } from "node:stream";

// 校验用官方 schema 的子集，随测试一起入库：
// 依赖 .tmp 会让测试换台机器就跑不起来，而这些类型正是映射的判据。
const schema = JSON.parse(
	readFileSync(join(import.meta.dir, "acp-schema-subset.json"), "utf8"),
) as { $defs: Record<string, unknown> };

/**
 * 对 schema 的 $ref 做最小解析，并检查带 const 判别式的 oneOf。
 * 不引入校验库：这里只需要"变体名存在且必有字段齐全"这一层保证。
 */
function resolveRef(node: Record<string, unknown>): Record<string, unknown> {
	const ref = node.$ref;
	if (typeof ref !== "string") return node;
	const name = ref.replace("#/$defs/", "");
	const target = schema.$defs[name];
	if (!target) throw new Error(`Unknown $ref: ${ref}`);
	return target as Record<string, unknown>;
}

/** 收集一个 schema 节点合并后的 required（含 allOf 展平）。 */
function requiredOf(node: Record<string, unknown>): string[] {
	const own = Array.isArray(node.required) ? (node.required as string[]) : [];
	const allOf = Array.isArray(node.allOf) ? (node.allOf as Record<string, unknown>[]) : [];
	return [...own, ...allOf.flatMap((part) => requiredOf(resolveRef(part)))];
}

/** 按 `sessionUpdate` 判别式找到 SessionUpdate 对应变体。 */
function sessionUpdateVariant(name: string): Record<string, unknown> {
	const union = schema.$defs.SessionUpdate as { oneOf: Record<string, unknown>[] };
	const variant = union.oneOf.find((entry) => {
		const props = entry.properties as Record<string, { const?: string }> | undefined;
		return props?.sessionUpdate?.const === name;
	});
	if (!variant) throw new Error(`No SessionUpdate variant: ${name}`);
	return variant;
}

describe("frame-mapper ↔ 官方 schema", () => {
	test("文本增量映射成合法的 agent_message_chunk", () => {
		const updates = frameToUpdates({
			type: "stream_event",
			event: {
				type: "content_block_delta",
				delta: { type: "text_delta", text: "你好", id: "blk-1" },
			},
		});
		expect(updates).toHaveLength(1);
		const update = updates[0];
		expect(update.sessionUpdate).toBe("agent_message_chunk");

		const variant = sessionUpdateVariant("agent_message_chunk");
		for (const field of requiredOf(variant)) expect(update).toHaveProperty(field);
		// allOf 里的 ContentChunk 规定 content 是 ContentBlock。
		expect((update as { content: { type: string } }).content.type).toBe("text");
	});

	test("推理增量映射成 agent_thought_chunk", () => {
		const updates = frameToUpdates({
			type: "stream_event",
			event: {
				type: "content_block_delta",
				delta: { type: "reasoning_delta", text: "想想", id: "r-1" },
			},
		});
		expect(updates[0].sessionUpdate).toBe("agent_thought_chunk");
	});

	test("工具启动帧的 kind 是 schema 认可的枚举值", () => {
		const updates = frameToUpdates({
			type: "tool_started",
			toolUseId: "tool-1",
			toolName: "Bash",
			input: { command: "bun test" },
		});
		const update = updates[0] as { kind: string; title: string; status: string };
		const kinds = (schema.$defs.ToolKind as { oneOf: { const: string }[] }).oneOf.map(
			(variant) => variant.const,
		);
		expect(kinds).toContain(update.kind);
		expect(update.status).toBe("pending");
		expect(update.title).toContain("Bash");
	});

	test("工具输出被包成 ToolCallContent 的 content 变体", () => {
		const updates = frameToUpdates({ type: "tool_output", toolUseId: "tool-1", output: "ok" });
		const content = (updates[0] as { content: { type: string; content: unknown }[] }).content;
		expect(content).toHaveLength(1);
		// 裸 ContentBlock 在这里不合法，必须带 type: "content" 这层包装。
		expect(content[0].type).toBe("content");
		const allowed = (schema.$defs.ToolCallContent as { oneOf: { properties: { type: { const: string } } }[] })
			.oneOf.map((variant) => variant.properties.type.const);
		expect(allowed).toContain(content[0].type);
	});

	test("未知帧被静默丢弃而不是硬塞语义", () => {
		expect(frameToUpdates({ type: "presence_changed" })).toEqual([]);
		expect(frameToUpdates({ type: "stream_event", event: { type: "message_start" } })).toEqual([]);
	});
});

describe("工具标题与类别", () => {
	test("文件类工具标题带文件名", () => {
		expect(toolTitle("Write", { file_path: "/a/b/c.ts" })).toBe("Write c.ts");
		expect(toolTitle("Bash", { command: "ls -la" })).toBe("Bash ls -la");
		// 没有可用字段时回落到工具名，而不是空标题（ACP 要求 title 必填）。
		expect(toolTitle("TodoWrite", {})).toBe("TodoWrite");
	});

	test("常见工具映射到合理类别", () => {
		expect(toolKindOf("Read")).toBe("read");
		expect(toolKindOf("Edit")).toBe("edit");
		expect(toolKindOf("Grep")).toBe("search");
		expect(toolKindOf("Bash")).toBe("execute");
		expect(toolKindOf("Unknown")).toBe("other");
	});
});

describe("stdio 传输", () => {
	test("按行解析并回写合法 JSON-RPC", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const transport = createStdioTransport(input, output);

		const received: unknown[] = [];
		transport.onMessage((message) => received.push(message));

		let written = "";
		output.on("data", (chunk: Buffer) => {
			written += chunk.toString("utf8");
		});

		// 一次写入两条消息，验证按 \n 切分而不是攒到 EOF。
		input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"session/new","params":{}}\n');

		expect(received).toHaveLength(2);
		expect((received[0] as { method: string }).method).toBe("initialize");

		transport.write(buildResult(1, { ok: true }));
		// stdout 只允许出现协议消息本身，且每条以换行结束。
		expect(written.endsWith("\n")).toBe(true);
		expect(written.trim().split("\n")).toHaveLength(1);
		expect(JSON.parse(written.trim())).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
	});

	test("非法 JSON 回 parse error 且 id 为 null", () => {
		const input = new PassThrough();
		const output = new PassThrough();
		createStdioTransport(input, output);

		let written = "";
		output.on("data", (chunk: Buffer) => {
			written += chunk.toString("utf8");
		});

		input.write("not json\n");
		const parsed = JSON.parse(written.trim());
		expect(parsed.id).toBeNull();
		expect(parsed.error.code).toBe(ACP_ERROR.parseError);
	});
});

describe("错误与结果构造", () => {
	test("buildError 省略空的 data 字段", () => {
		const frame = buildError(7, ACP_ERROR.methodNotFound, "nope");
		expect(frame).toEqual({
			jsonrpc: "2.0",
			id: 7,
			error: { code: ACP_ERROR.methodNotFound, message: "nope" },
		});
	});

	test("协议版本是 v1", () => {
		expect(ACP_PROTOCOL_VERSION).toBe(1);
	});
});
describe("block_delta（实际在用的流式通道）", () => {
	test("output 增量映射成 agent_message_chunk", () => {
		const updates = frameToUpdates({
			type: "block_delta",
			blockId: "blk-1",
			kind: "output",
			text: "你好",
		});
		expect(updates).toHaveLength(1);
		expect(updates[0].sessionUpdate).toBe("agent_message_chunk");
		// blockId 充作 messageId，客户端据此把碎片拼回一条消息。
		expect((updates[0] as { messageId?: string }).messageId).toBe("blk-1");
	});

	test("reasoning 增量映射成 agent_thought_chunk", () => {
		const updates = frameToUpdates({
			type: "block_delta",
			blockId: "r-1",
			kind: "reasoning",
			text: "想想",
		});
		expect(updates[0].sessionUpdate).toBe("agent_thought_chunk");
	});

	test("空文本不产生更新", () => {
		expect(frameToUpdates({ type: "block_delta", blockId: "b", kind: "output", text: "" })).toEqual([]);
	});

	test("输出符合官方 schema 的必需字段", () => {
		const update = frameToUpdates({
			type: "block_delta",
			blockId: "b",
			kind: "output",
			text: "x",
		})[0];
		const variant = sessionUpdateVariant("agent_message_chunk");
		for (const field of requiredOf(variant)) expect(update).toHaveProperty(field);
	});
});
