/**
 * `isPluginInvokableTool` — the gate for `tools.invoke`.
 *
 * Two properties matter and nothing else does: the enumerated NarraFork tool names are
 * accepted, and the `mcp__<server>__<tool>` pattern is accepted while a look-alike that
 * cannot be a real MCP tool name is rejected. The list is intentionally broad, so these
 * cases pin the shape rather than a curated subset.
 *
 * ISOLATION: pure functions; no database, no runtime.
 */
import { describe, expect, test } from "bun:test";
import {
	isPluginInvokableTool,
	PLUGIN_INVOKABLE_MCP_PREFIX,
	PLUGIN_INVOKABLE_TOOLS,
} from "../protocol";

describe("isPluginInvokableTool", () => {
	test("accepts every enumerated tool", () => {
		for (const tool of PLUGIN_INVOKABLE_TOOLS) {
			// The wildcard entry is a pattern, not a literal name.
			if (tool === `${PLUGIN_INVOKABLE_MCP_PREFIX}*`) continue;
			expect(isPluginInvokableTool(tool)).toBe(true);
		}
	});

	test("covers the high-authority tools by name", () => {
		for (const tool of ["Bash", "Terminal", "Eval", "Agent", "Write", "Edit", "McpAdmin"]) {
			expect(isPluginInvokableTool(tool)).toBe(true);
		}
	});

	test("accepts a well-formed MCP tool name", () => {
		expect(isPluginInvokableTool("mcp__github__create_issue")).toBe(true);
		expect(isPluginInvokableTool("mcp__my-server__do.it")).toBe(true);
	});

	test("rejects MCP names missing a segment", () => {
		expect(isPluginInvokableTool("mcp__")).toBe(false);
		expect(isPluginInvokableTool("mcp__server__")).toBe(false);
		expect(isPluginInvokableTool("mcp__server")).toBe(false);
		expect(isPluginInvokableTool("mcp__server___")).toBe(false);
	});

	test("rejects the bare wildcard and unknown names", () => {
		expect(isPluginInvokableTool("mcp__*")).toBe(false);
		expect(isPluginInvokableTool("NoSuchTool")).toBe(false);
		expect(isPluginInvokableTool("")).toBe(false);
	});

	test("rejects path and whitespace shaped input", () => {
		expect(isPluginInvokableTool("../../etc/passwd")).toBe(false);
		expect(isPluginInvokableTool(" Read")).toBe(false);
		expect(isPluginInvokableTool("mcp__a b__c")).toBe(false);
	});
});
