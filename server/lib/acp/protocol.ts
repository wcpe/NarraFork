/**
 * Agent Client Protocol（ACP）类型定义。
 *
 * 全部依据官方 schema（agentclientprotocol.com/protocol/v1）：
 * JSON-RPC 2.0 信封 + ACP 自定义的会话/内容类型。
 * 只声明 NarraFork 实际用到的部分，其余留待后续阶段。
 */

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 信封
// ---------------------------------------------------------------------------

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: number | string;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: JsonRpcErrorObject;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** ACP 沿用的 JSON-RPC 标准错误码。 */
export const ACP_ERROR = {
	parseError: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internalError: -32603,
	/** 会话不存在（ACP 自定义）。 */
	unknownSession: -32002,
} as const;

// ---------------------------------------------------------------------------
// 协议常量
// ---------------------------------------------------------------------------

/** 当前稳定协议版本（schema 中 v1 为 Latest）。 */
export const ACP_PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------

export interface ClientCapabilities {
	fs?: { readTextFile?: boolean; writeTextFile?: boolean };
	terminal?: boolean;
}

export interface InitializeRequest {
	protocolVersion: number;
	clientCapabilities?: ClientCapabilities;
	clientInfo?: { name: string; version?: string; title?: string };
}

export interface AgentCapabilities {
	loadSession?: boolean;
	promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
	mcpCapabilities?: { http?: boolean; sse?: boolean };
	sessionCapabilities?: Record<string, unknown>;
}

export interface InitializeResponse {
	protocolVersion: number;
	agentCapabilities: AgentCapabilities;
	agentInfo?: { name: string; version?: string; title?: string };
	authMethods?: unknown[];
}

// ---------------------------------------------------------------------------
// session/new
// ---------------------------------------------------------------------------

export interface NewSessionRequest {
	/** Must be absolute (protocol requirement). */
	cwd: string;
	mcpServers?: unknown[];
	additionalDirectories?: string[];
}

export interface NewSessionResponse {
	sessionId: string;
	modes?: unknown;
	configOptions?: unknown;
}

// ---------------------------------------------------------------------------
// session/prompt
// ---------------------------------------------------------------------------

export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource_link"; uri: string; mimeType?: string; name?: string }
	| { type: "resource"; resource: unknown };

export interface PromptRequest {
	sessionId: string;
	prompt: ContentBlock[];
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface PromptResponse {
	stopReason: StopReason;
}

// ---------------------------------------------------------------------------
// session/update（agent → client 通知）
// ---------------------------------------------------------------------------

export interface SessionNotification {
	sessionId: string;
	update: SessionUpdate;
}

/** ACP 工具调用的执行状态（schema: ToolCallStatus）。 */
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

/** ACP 工具类别（schema: ToolKind），决定编辑器给的图标与交互。 */
export type ToolKind =
	| "read"
	| "edit"
	| "delete"
	| "move"
	| "search"
	| "execute"
	| "think"
	| "fetch"
	| "switch_mode"
	| "other";

/**
 * 工具调用的内容块（schema: ToolCallContent）。
 * 注意它和 ContentBlock 不是一回事：文本要再套一层 `type: "content"`。
 */
export type ToolCallContent =
	| { type: "content"; content: ContentBlock }
	| { type: "diff"; path: string; oldText?: string | null; newText: string }
	| { type: "terminal"; terminalId: string };

export type SessionUpdate =
	| { sessionUpdate: "agent_message_chunk"; content: ContentBlock; messageId?: string }
	| { sessionUpdate: "agent_thought_chunk"; content: ContentBlock; messageId?: string }
	| { sessionUpdate: "user_message_chunk"; content: ContentBlock; messageId?: string }
	| {
			sessionUpdate: "tool_call";
			toolCallId: string;
			title: string;
			name?: string;
			kind?: ToolKind;
			status?: ToolCallStatus;
			content?: ToolCallContent[];
			rawInput?: unknown;
			rawOutput?: unknown;
	  }
	| {
			sessionUpdate: "tool_call_update";
			toolCallId: string;
			title?: string;
			name?: string;
			kind?: ToolKind;
			status?: ToolCallStatus;
			content?: ToolCallContent[];
			rawInput?: unknown;
			rawOutput?: unknown;
	  };

// ---------------------------------------------------------------------------
// session/cancel（client → agent 通知）
// ---------------------------------------------------------------------------

export interface CancelNotification {
	sessionId: string;
}

// ---------------------------------------------------------------------------
// 方法名
// ---------------------------------------------------------------------------

export const ACP_METHODS = {
	initialize: "initialize",
	newSession: "session/new",
	prompt: "session/prompt",
	cancel: "session/cancel",
	close: "session/close",
	/** agent → client */
	update: "session/update",
	requestPermission: "session/request_permission",
} as const;
