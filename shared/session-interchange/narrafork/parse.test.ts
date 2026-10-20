import { describe, expect, test } from "bun:test";
import { parseNarraforkSession } from "./parse";

function encode(value: unknown): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

function wrapper(session: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return {
		format: "narrafork-session",
		version: 1,
		exportedAt: "2026-10-20T00:00:00.000Z",
		session: {
			source: "narrafork",
			externalId: "narr-1",
			createdAt: "2026-10-19T00:00:00.000Z",
			updatedAt: "2026-10-19T01:00:00.000Z",
			messages: [],
			subagents: [],
			warnings: [],
			...session,
		},
		...extra,
	};
}

const text = (value: string) => ({ type: "text", text: value });

describe("parseNarraforkSession", () => {
	test("reads a full session: four message kinds, a subagent and its sidechain", () => {
		const parsed = parseNarraforkSession(
			encode(
				wrapper({
					title: "Exported",
					cwd: "/work",
					model: "claude-sonnet-4",
					messages: [
						{ role: "user", timestamp: "t1", blocks: [text("hello")] },
						{
							role: "assistant",
							timestamp: "t2",
							model: "claude-sonnet-4",
							blocks: [
								{
									type: "reasoning",
									text: "thinking",
									signature: { provider: "anthropic", value: "sig", officialAnthropic: true },
								},
								{
									type: "tool_use",
									id: "tu-1",
									name: "Task",
									input: { probe: 1 },
									subagentRef: "ref-1",
								},
							],
						},
						{
							role: "tool_result",
							timestamp: "t3",
							toolUseId: "tu-1",
							output: "done",
							isError: false,
						},
						{ role: "compact", timestamp: "t4", summary: "earlier work" },
					],
					subagents: [
						{
							ref: "ref-1",
							parentToolUseId: "tu-1",
							subagentType: "explore",
							title: "Scout",
							messages: [{ role: "user", timestamp: "s1", blocks: [text("look")] }],
						},
					],
				}),
			),
		);

		expect(parsed.source).toBe("narrafork");
		expect(parsed.title).toBe("Exported");
		expect(parsed.cwd).toBe("/work");
		expect(parsed.messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"tool_result",
			"compact",
		]);
		expect(parsed.subagents).toHaveLength(1);
		expect(parsed.subagents[0].messages).toHaveLength(1);
		// The tool_use keeps the subagentRef that ties the sidechain to its spawning call.
		const assistant = parsed.messages[1];
		if (assistant.role !== "assistant") throw new Error("shape");
		const call = assistant.blocks.find((b) => b.type === "tool_use");
		expect(call).toMatchObject({ type: "tool_use", subagentRef: "ref-1", input: { probe: 1 } });
	});

	test("rejects a file whose version is newer than this reader", () => {
		expect(() => parseNarraforkSession(encode(wrapper({}, { version: 99 })))).toThrow(
			/newer than this instance understands/,
		);
	});

	test("rejects a foreign format so a CLI transcript is not silently imported as native", () => {
		expect(() => parseNarraforkSession(encode(wrapper({}, { format: "claude-code" })))).toThrow(
			/format must be/,
		);
	});

	test("rejects malformed JSON instead of importing a truncated file", () => {
		expect(() => parseNarraforkSession(new TextEncoder().encode("{"))).toThrow(/not valid JSON/);
	});

	test("rejects an image in an assistant turn, which the loop cannot replay", () => {
		expect(() =>
			parseNarraforkSession(
				encode(
					wrapper({
						messages: [
							{
								role: "assistant",
								timestamp: "t",
								blocks: [{ type: "image", mediaType: "image/png", data: "AA" }],
							},
						],
					}),
				),
			),
		).toThrow(/image in an assistant turn/);
	});

	test("rejects a tool_result whose isError is missing rather than assuming success", () => {
		expect(() =>
			parseNarraforkSession(
				encode(
					wrapper({
						messages: [{ role: "tool_result", timestamp: "t", toolUseId: "tu", output: "x" }],
					}),
				),
			),
		).toThrow(/isError must be a boolean/);
	});

	test("accepts a tool_result carrying image blocks as structured output", () => {
		const parsed = parseNarraforkSession(
			encode(
				wrapper({
					messages: [
						{
							role: "tool_result",
							timestamp: "t",
							toolUseId: "tu",
							isError: false,
							output: [{ type: "image", mediaType: "image/png", data: "AA" }],
						},
					],
				}),
			),
		);
		const result = parsed.messages[0];
		if (result.role !== "tool_result") throw new Error("shape");
		expect(Array.isArray(result.output)).toBe(true);
	});
});
