/**
 * NarraFork WebSocket 帧 → ACP `session/update` 的映射。
 *
 * 纯函数，不碰网络也不持有状态：桥进程把收到的每一帧丢进来，
 * 拿到 0..n 条 ACP 更新再写出去。这样映射规则可以脱离传输单独测试，
 * 也不用为了一个字段改动去起一个真实实例。
 *
 * 映射依据是 NarraFork 实际广播的帧（见 services/narrator-event-handler.ts）：
 *   stream_event + content_block_delta/text_delta  → agent_message_chunk
 *   stream_event + content_block_delta/reasoning_delta → agent_thought_chunk
 *   tool_started  → tool_call（status: pending）
 *   tool_executing → tool_call_update（status: in_progress）
 *   tool_completed → tool_call_update（终态）
 *   tool_output   → tool_call_update（content）
 */

import type { ContentBlock, SessionUpdate } from "./protocol";

/** NarraFork 广播帧里我们关心的部分。 */
export interface NarratorFrame {
	type: string;
	narratorId?: string;
	event?: unknown;
	toolUseId?: string;
	toolName?: string;
	toolCallId?: string;
	input?: unknown;
	output?: string;
	status?: string;
	durationMs?: number;
	message?: unknown;
	/** `block_delta`：块标识（充作 ACP 的 messageId）。 */
	blockId?: string;
	/** `block_delta`：输出正文还是推理过程。 */
	kind?: "output" | "reasoning";
	/** `block_delta`：本段增量文本。 */
	text?: string;
	/** `permission_request`：待决定的权限请求。 */
	request?: unknown;
	[k: string]: unknown;
}

/** ACP 的工具类别，决定编辑器用哪个图标。 */
type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";

/** NarraFork 工具名 → ACP ToolKind。 */
export function toolKindOf(toolName: string): ToolKind {
	switch (toolName) {
		case "Read":
		case "NotebookRead":
			return "read";
		case "Write":
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit":
			return "edit";
		case "Glob":
		case "Grep":
		case "Search":
			return "search";
		case "Bash":
		case "BashOutput":
		case "KillShell":
			return "execute";
		case "WebFetch":
		case "WebSearch":
			return "fetch";
		case "TodoWrite":
			return "think";
		default:
			return "other";
	}
}

/**
 * 把一帧 NarraFork 广播翻译成 ACP 更新。
 *
 * 不认识的帧返回空数组——NarraFork 的帧类型比 ACP 的 SessionUpdate 多得多，
 * 那些在这条链路上没有对应语义，静默丢弃比硬塞更安全。
 */
export function frameToUpdates(frame: NarratorFrame): SessionUpdate[] {
	switch (frame.type) {
		// 新版广播协议：文本/推理以 `block_delta` 推送，是实际在用的流式通道。
		case "block_delta":
			return blockDeltaToUpdates(frame);
		// 旧协议保留：仍在部分路径（如子代理）发出。
		case "stream_event":
			return streamEventToUpdates(frame.event);
		case "tool_started":
			return [
				{
					sessionUpdate: "tool_call",
					toolCallId: toolCallIdOf(frame),
					title: toolTitle(frame.toolName, frame.input),
					name: frame.toolName,
					kind: toolKindOf(frame.toolName ?? ""),
					status: "pending",
					...(frame.input !== undefined ? { rawInput: frame.input } : {}),
				},
			];
		case "tool_executing":
			return [
				{
					sessionUpdate: "tool_call_update",
					toolCallId: toolCallIdOf(frame),
					status: "in_progress",
				},
			];
		case "tool_output":
			return [
				{
					sessionUpdate: "tool_call_update",
					toolCallId: toolCallIdOf(frame),
					// 工具结果在 ACP 里是 ToolCallContent，不是裸的 ContentBlock：
					// 必须套一层 { type: "content", content } 才合法。
					content: [
						{
							type: "content" as const,
							content: textContent(typeof frame.output === "string" ? frame.output : ""),
						},
					],
				},
			];
		case "tool_completed":
			return [
				{
					sessionUpdate: "tool_call_update",
					toolCallId: toolCallIdOf(frame),
					status: isFailedStatus(frame.status) ? "failed" : "completed",
				},
			];
		default:
			return [];
	}
}

/**
 * `block_delta` → ACP 内容增量。
 *
 * `kind` 决定它是回答正文还是思考过程。`blockId` 充当 ACP 的 messageId：
 * 同一块的多个增量共享它，ACP 客户端据此把碎片拼回一条消息。
 */
function blockDeltaToUpdates(frame: NarratorFrame): SessionUpdate[] {
	const text = typeof frame.text === "string" ? frame.text : "";
	if (!text) return [];
	const messageId = typeof frame.blockId === "string" ? frame.blockId : undefined;
	const update = frame.kind === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk";
	return [
		{
			sessionUpdate: update,
			content: { type: "text", text },
			...(messageId ? { messageId } : {}),
		} as SessionUpdate,
	];
}

function streamEventToUpdates(event: unknown): SessionUpdate[] {	if (!event || typeof event !== "object") return [];
	const payload = event as { type?: string; delta?: Record<string, unknown> };
	if (payload.type !== "content_block_delta" || !payload.delta) return [];
	const delta = payload.delta;

	if (delta.type === "text_delta" && typeof delta.text === "string") {
		const messageId = typeof delta.id === "string" ? delta.id : undefined;
		return [
			{
				sessionUpdate: "agent_message_chunk",
				content: textContent(delta.text),
				...(messageId ? { messageId } : {}),
			},
		];
	}
	if (delta.type === "reasoning_delta" && typeof delta.text === "string") {
		const messageId = typeof delta.id === "string" ? delta.id : undefined;
		return [
			{
				sessionUpdate: "agent_thought_chunk",
				content: textContent(delta.text),
				...(messageId ? { messageId } : {}),
			},
		];
	}
	return [];
}

function textContent(text: string): ContentBlock {
	return { type: "text", text };
}

/** NarraFork 的工具行在 `toolUseId` 上，部分帧用 `toolCallId`。 */
function toolCallIdOf(frame: NarratorFrame): string {
	return (frame.toolUseId ?? frame.toolCallId ?? "").toString();
}

function isFailedStatus(status: string | undefined): boolean {
	return status === "failed" || status === "error" || status === "cancelled";
}

/**
 * 工具行标题：ACP 要求一句人能读的话，而编辑器会把它直接放在卡片上。
 * 文件类工具带路径，其余回落到工具名。
 */
export function toolTitle(toolName: string | undefined, input: unknown): string {
	const name = toolName ?? "Tool";
	const record = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
	const path =
		typeof record?.file_path === "string"
			? record.file_path
			: typeof record?.path === "string"
				? record.path
				: typeof record?.notebook_path === "string"
					? record.notebook_path
					: undefined;
	if (path) return `${name} ${basenamePath(path)}`;
	if (typeof record?.command === "string") return `${name} ${record.command}`;
	if (typeof record?.pattern === "string") return `${name} ${record.pattern}`;
	return name;
}

function basenamePath(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? path;
}