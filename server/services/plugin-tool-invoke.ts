/**
 * Host-side handler for `tools.invoke`.
 *
 * Lets a plugin run ONE tool from `PLUGIN_INVOKABLE_TOOLS` against a live narrator. The
 * point is to give external integrations (the gw6 executor, in practice) the ability to
 * drive a browser or read structure through the same machinery a model would use, without
 * handing them a general "run any tool" primitive.
 *
 * Authority is not widened anywhere:
 *
 *  - the tool name must be in the allowlist (no `Bash`, no `Agent`, no filesystem
 *    mutation, no administration surface);
 *  - the call is anchored to a narrator the caller names, and that narrator's stored
 *    cwd / model / provider are what the tool sees. A plugin cannot invent a context;
 *  - the ordinary permission handler runs, so the user still approves whatever the
 *    narrator's permission mode says needs approving;
 *  - the tool's own zod schema validates the input exactly as on the model path.
 *
 * What it deliberately does NOT do: synthesize a `toolCallBinding`. The binding exists as
 * a durable receipt for calls the agent loop is about to run, and inventing one would
 * forge execution evidence that never happened. `requireToolCallBinding` is therefore
 * switched off on this path, which is the same treatment `Eval`'s internal Read bridge
 * gets for its own child calls.
 */
import { logger } from "../lib/logger";
import { executeTool } from "../lib/agent/tool-executor";
import type { AgentConfig } from "../lib/agent/types";
import { toolRegistry } from "../lib/agent/tool-registry";
import { isPluginInvokableTool } from "../lib/plugins/protocol";
import { handlePermission } from "./narrator-permission";
import { narratorService } from "./narrator-service";

export interface ToolInvokeInput {
	narratorId: string;
	tool: string;
	input?: Record<string, unknown>;
	toolUseId?: string;
}

export interface ToolInvokeResult {
	narratorId: string;
	tool: string;
	toolUseId: string;
	ok: boolean;
	/** The tool's textual result, as the model would have received it. */
	output: string;
	isError: boolean;
	durationMs: number;
	/** Base64 image attachments, when the tool produced any (e.g. Browser screenshots). */
	images?: Array<{ format: string; base64: string }>;
	metadata?: Record<string, unknown>;
}

const MAX_INPUT_BYTES = 256 * 1024;

/**
 * Run one allowlisted tool for `input.narratorId`.
 *
 * Returns the executor's result verbatim; the caller decides how to shape it for its
 * own wire protocol.
 */
export async function invokePluginTool(input: ToolInvokeInput): Promise<ToolInvokeResult> {
	const toolName = String(input.tool || "");
	if (!isPluginInvokableTool(toolName)) {
		throw Object.assign(new Error(`插件不能调用工具 ${toolName || "(空)"}`), {
			code: "tool_not_invokable",
		});
	}

	const tool = toolRegistry.get(toolName);
	if (!tool) {
		throw Object.assign(new Error(`没有这个工具：${toolName}`), { code: "tool_not_found" });
	}

	const toolInput = input.input && typeof input.input === "object" ? input.input : {};
	const inputBytes = JSON.stringify(toolInput).length;
	if (inputBytes > MAX_INPUT_BYTES) {
		throw Object.assign(new Error(`参数过大：${inputBytes} 字节`), { code: "input_too_large" });
	}

	// Anchor to a real narrator: its stored cwd and model become the execution context.
	// `provider` is intentionally left empty — the row does not carry one, and the tool
	// path only needs it to shape provider-specific tool payloads, which none of the
	// allowlisted tools depend on.
	const narrator = await narratorService.getById(input.narratorId);
	const cwd = String(narrator.cwd || process.cwd());
	const toolUseId = String(input.toolUseId || `plugin-${Date.now().toString(36)}`);
	const signal = new AbortController().signal;

	const config: AgentConfig = {
		narratorId: input.narratorId,
		conversationId: input.narratorId,
		model: String(narrator.model || ""),
		provider: "",
		cwd,
		locale: "zh-CN",
		signal,
		// No durable receipt exists for a plugin-initiated call, and forging one would
		// fabricate execution evidence. See the header comment.
		requireToolCallBinding: false,
		permissionHandler: (name, toolInput, id, options) =>
			handlePermission(input.narratorId, signal, name, toolInput, id, cwd, "zh-CN", undefined, options),
	};

	const result = await executeTool({ name: toolName, toolUseId, input: toolInput }, config);

	logger.info("Plugin invoked tool", {
		narratorId: input.narratorId,
		tool: toolName,
		toolUseId,
		isError: Boolean(result.isError),
	});

	return {
		narratorId: input.narratorId,
		tool: toolName,
		toolUseId,
		ok: !result.isError,
		output: result.output,
		isError: Boolean(result.isError),
		durationMs: result.durationMs,
		...(result.images?.length ? { images: result.images } : {}),
		...(result.metadata ? { metadata: result.metadata } : {}),
	};
}
