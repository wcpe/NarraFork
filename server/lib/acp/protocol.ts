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

/**
 * 会话模式（schema: SessionMode / SessionModeState）。
 *
 * ACP 用它表达"这个会话现在处于哪种工作方式"，由编辑器渲染成模式选择器。
 * 对应到 NarraFork 就是权限模式——两者的语义本来就是同一件事：
 * 决定 agent 能否直接改文件、跑命令，还是必须先问过人。
 */
export interface SessionMode {
	id: string;
	name: string;
	description?: string;
}

export interface SessionModeState {
	currentModeId: string;
	availableModes: SessionMode[];
}

/**
 * 会话配置项（schema: SessionConfigOption）。
 *
 * 用于模型、推理强度这类"可以在会话里切换"的设置。ACP 的
 * `session/set_config_option` 按 `configId` 定位，值分 boolean 与 value_id 两种。
 */
export interface SessionConfigOptionValue {
	value: string;
	name: string;
	description?: string;
}

export interface SessionConfigSelectOption {
	id: string;
	name: string;
	description?: string;
	currentValue: string;
	options: SessionConfigOptionValue[];
}

export interface SessionConfigBooleanOption {
	id: string;
	name: string;
	description?: string;
	type: "boolean";
	currentValue: boolean;
}

export type SessionConfigOption = SessionConfigSelectOption | SessionConfigBooleanOption;

export interface SetSessionModeRequest {
	sessionId: string;
	modeId: string;
}

/** 设置配置项：boolean 变体带 value:boolean，value_id 变体带 value:string。 */
export interface SetSessionConfigOptionRequest {
	sessionId: string;
	configId: string;
	value: string | boolean;
}

export interface SetSessionConfigOptionResponse {
	configOptions: SessionConfigOption[];
}
/** client → agent：启动会话时的 MCP server 声明。 */
export type McpServerSpec =
	| { name: string; command: string; args: string[]; env: Record<string, string> }
	| { name: string; url: string; headers?: Record<string, string> };

export interface NewSessionRequest {
	/** Must be absolute (protocol requirement). */
	cwd: string;
	/** 协议里是必填字段；缺省按空数组处理。 */
	mcpServers?: McpServerSpec[];
	additionalDirectories?: string[];
}

export interface NewSessionResponse {
	sessionId: string;
	modes?: SessionModeState;
	configOptions?: SessionConfigOption[];
}

/** agent → client：让编辑器的斜杠菜单显示可用命令。 */
export interface AvailableCommand {
	/** 不含前导斜杠。 */
	name: string;
	description: string;
	/** 输入形态；省略表示无参数。 */
	input?: { type: "unstructured"; hint?: string } | null;
}

export interface AvailableCommandsUpdate {
	sessionUpdate: "available_commands_update";
	availableCommands: AvailableCommand[];
}

// ---------------------------------------------------------------------------
// 会话生命周期：load / resume / list / delete
// ---------------------------------------------------------------------------

/** 会话摘要，用于 session/list 与 list_sessions 响应。 */
export interface SessionSummary {
	sessionId: string;
	cwd: string;
	/** 展示用标题；没有标题时可以省略。 */
	title?: string;
	/** 最近一次活动时间（ISO 8601）。 */
	updatedAt?: string;
}

export interface LoadSessionRequest {
	sessionId: string;
	cwd: string;
	mcpServers?: McpServerSpec[];
	additionalDirectories?: string[];
}

export interface LoadSessionResponse {
	modes?: SessionModeState;
	configOptions?: SessionConfigOption[];
}

export interface ResumeSessionRequest {
	sessionId: string;
	cwd: string;
	mcpServers?: McpServerSpec[];
	additionalDirectories?: string[];
}

export interface ResumeSessionResponse {
	modes?: SessionModeState;
	configOptions?: SessionConfigOption[];
}

export interface ListSessionsRequest {
	/** 按工作目录过滤；省略表示不限。 */
	cwd?: string;
	cursor?: string;
}

export interface ListSessionsResponse {
	sessions: SessionSummary[];
	nextCursor?: string | null;
}

export interface DeleteSessionRequest {
	sessionId: string;
}

export interface CloseSessionRequest {
	sessionId: string;
}

// ---------------------------------------------------------------------------
// session/request_permission（agent → client）
// ---------------------------------------------------------------------------

/** agent 请求授权的单个选项。 */
export interface PermissionOption {
	optionId: string;
	name: string;
	/** allow_once / allow_always / reject_once / reject_always */
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface RequestPermissionRequest {
	sessionId: string;
	toolCall: { toolCallId: string; title?: string; name?: string; kind?: ToolKind };
	options: PermissionOption[];
}

export type RequestPermissionOutcome =
	| { outcome: "selected"; optionId: string }
	| { outcome: "cancelled" };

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
	  }
	/** 编辑器的斜杠菜单据此刷新。 */
	| AvailableCommandsUpdate;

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
	/** 恢复会话并重放历史。 */
	load: "session/load",
	resume: "session/resume",
	list: "session/list",
	delete: "session/delete",
	/** 切换会话模式（权限模式）。 */
	setMode: "session/set_mode",
	/** 切换会话配置项（模型等）。 */
	setConfigOption: "session/set_config_option",
	/** agent → client */
	update: "session/update",
	requestPermission: "session/request_permission",
} as const;
