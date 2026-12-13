/**
 * ACP 桥进程访问已运行实例的客户端。
 *
 * 两个通道，各有各的理由：
 *   - REST 用于"发指令"：建 narrator、发消息、中断。这些是请求-响应，无需长连接。
 *   - WebSocket 用于"收事件"：NarraFork 的文本增量、工具调用、最终消息都只经
 *     `/ws/narrator` 广播，REST 侧没有可轮询的消息接口。
 *
 * 鉴权统一用本机 ACP 令牌（见 server/lib/acp-local-token.ts）：
 * REST 走 `Authorization: Bearer`，WS 走 `?token=`（握手无法自定义头）。
 */

import { readAcpToken } from "../acp-local-token";
import type { NarratorFrame } from "./frame-mapper";

export interface AcpBridgeConfig {
	/** 实例地址，例如 http://127.0.0.1:7778 */
	baseUrl: string;
	/** 覆盖令牌来源；默认读 $NARRAFORK_HOME/acp-token。 */
	token?: string;
}

export interface NarratorSummary {
	id: string;
	title?: string | null;
}

export class NarraForkClient {
	private readonly baseUrl: string;
	private readonly wsBaseUrl: string;
	private readonly token: string;

	constructor(config: AcpBridgeConfig) {
		this.baseUrl = config.baseUrl.replace(/\/+$/, "");
		this.wsBaseUrl = this.baseUrl.replace(/^http/, "ws");
		const token = config.token?.trim() || readAcpToken();
		if (!token) {
			throw new Error(
				"找不到 ACP 令牌：请先启动一次 NarraFork 服务（它会在数据目录写入 acp-token），" +
					`或用 --token=... 显式指定。预期路径：$NARRAFORK_HOME/acp-token`,
			);
		}
		this.token = token;
	}

	private async request<T>(path: string, init?: RequestInit): Promise<T> {
		const response = await fetch(`${this.baseUrl}${path}`, {
			...init,
			headers: {
				Authorization: `Bearer ${this.token}`,
				"Content-Type": "application/json",
				...(init?.headers as Record<string, string> | undefined),
			},
		});
		if (!response.ok) {
			// 把服务端的错误体带出来，ACP 那边才能给出可诊断的信息。
			const text = await response.text().catch(() => "");
			throw new Error(
				`NarraFork ${init?.method ?? "GET"} ${path} 失败: ${response.status} ${text.slice(0, 300)}`,
			);
		}
		const text = await response.text();
		return (text ? JSON.parse(text) : {}) as T;
	}

	/** 创建会话（对应 ACP 的 session/new）。 */
	async createNarrator(input: {
		cwd: string;
		title?: string;
		model?: string;
		/** 随会话启用的 MCP server；服务端会写进实例设置并在本会话标记启用。 */
		mcpServers?: Array<Record<string, unknown>>;
	}): Promise<NarratorSummary> {
		return this.request<NarratorSummary>("/api/narrators", {
			method: "POST",
			body: JSON.stringify({
				title: input.title,
				cwd: input.cwd,
				...(input.model ? { model: input.model } : {}),
				...(input.mcpServers && input.mcpServers.length > 0
					? { mcpServers: input.mcpServers }
					: {}),
			}),
		});
	}

	/** 发送一条用户消息（对应 ACP 的 session/prompt）。端点会立即返回，回合在服务端异步进行。 */
	async sendMessage(narratorId: string, message: string): Promise<void> {
		await this.request(`/api/narrators/${encodeURIComponent(narratorId)}/messages`, {
			method: "POST",
			body: JSON.stringify({ message }),
		});
	}

	/** 中断当前回合（对应 ACP 的 session/cancel）。 */
	async interrupt(narratorId: string): Promise<void> {
		await this.request(`/api/narrators/${encodeURIComponent(narratorId)}/interrupt`, {
			method: "POST",
			body: JSON.stringify({}),
		});
	}

	/** 切换该会话使用的模型（对应 ACP 的 set_config_option 中的模型项）。 */
	async setModel(narratorId: string, model: string): Promise<void> {
		await this.request(`/api/narrators/${encodeURIComponent(narratorId)}/model`, {
			method: "PATCH",
			body: JSON.stringify({ model }),
		});
	}

	/** 切换权限模式（对应 ACP 的 session/set_mode）。 */
	async setPermissionMode(narratorId: string, permissionMode: string): Promise<void> {
		await this.request(`/api/narrators/${encodeURIComponent(narratorId)}/permission-mode`, {
			method: "PATCH",
			body: JSON.stringify({ permissionMode }),
		});
	}

	/**
	 * 该会话的当前详情：模型、权限模式。
	 *
	 * 用来把真实状态回给编辑器，而不是回显编辑器的请求——切换可能被服务端拒绝
	 * （例如 ask-in-passing 会话锁定 readOnly），回显会让两边显示不一致。
	 */
	async getSessionDetail(
		narratorId: string,
	): Promise<{ model?: string; permissionMode?: string; status?: string } | null> {
		try {
			return await this.request<{ model?: string; permissionMode?: string; status?: string }>(
				`/api/narrators/${encodeURIComponent(narratorId)}`,
			);
		} catch {
			return null;
		}
	}

	/** 可选的模型列表，供编辑器渲染模型下拉。 */
	async listModels(): Promise<Array<{ id: string; name: string; description?: string }>> {
		try {
			// 分页契约：该接口的 limit 上限是 100，超了会直接 400。
			const data = await this.request<{ items?: unknown[] }>("/api/model-catalog/options?limit=100");
			return parseModelOptions(data);
		} catch {
			return [];
		}
	}

	/** 该会话可用的斜杠命令，用于 available_commands_update。 */
	async listCommands(narratorId: string): Promise<Array<{ name: string; description: string }>> {
		try {
			const data = await this.request<unknown>(
				`/api/narrators/${encodeURIComponent(narratorId)}/commands`,
			);
			return parseCommandList(data);
		} catch {
			return [];
		}
	}

	/**
	 * 读会话历史，用于 session/load 重放。
	 *
	 * 走导出接口的 JSON 形态：它是唯一能一次性拿到"按顺序的 role + 正文"的路径。
	 * 只取对话需要的字段，工具调用明细不重放——编辑器侧的历史消息不需要它们。
	 */
	async loadTranscript(
		narratorId: string,
	): Promise<Array<{ role: "user" | "assistant"; text: string }>> {
		try {
			const response = await fetch(
				`${this.baseUrl}/api/narrators/${encodeURIComponent(narratorId)}/export?format=json&scope=visible`,
				{ headers: { Authorization: `Bearer ${this.token}` } },
			);
			if (!response.ok) return [];
			const text = await response.text();
			// 导出是流式写出的，可能被中途截断；解析失败时宁可回空也不要半截历史。
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return [];
			}
			return parseTranscript(parsed);
		} catch {
			return [];
		}
	}

	/** 会话列表，用于 session/list。 */
	async listSessions(cwd?: string): Promise<Array<{ id: string; title?: string; cwd?: string }>> {
		try {
			const data = await this.request<{ items?: unknown[] } | unknown[]>("/api/narrators?limit=50");
			return parseNarratorList(data, cwd);
		} catch {
			return [];
		}
	}

	/**
	 * 该 narrator 的运行状态。
	 *
	 * 回合结束只能靠它判定，不能靠"收到 assistant 消息"：`assistant_message` 每个
	 * API 轮次都发，一轮用户对话里有工具调用时会有多次。
	 *
	 * 读失败返回 `"unknown"`，调用方因此能区分"确实空闲"和"这次没读到"。
	 */
	async turnStatus(narratorId: string): Promise<"running" | "idle" | "unknown"> {
		try {
			const detail = await this.request<{ status?: string }>(
				`/api/narrators/${encodeURIComponent(narratorId)}`,
			);
			const status = detail?.status;
			if (typeof status !== "string") return "unknown";
			// working / waiting 都意味着还有事在做（waiting 在等权限或用户输入）。
			return status === "working" || status === "waiting" ? "running" : "idle";
		} catch {
			return "unknown";
		}
	}

	/**
	 * 打开该 narrator 的事件流。
	 *
	 * 订阅本身要等连接建立后才发 `subscribe` 帧——服务端按帧鉴权与限流，
	 * 握手阶段只验证令牌。
	 */
	openEventStream(
		narratorId: string,
		handlers: {
			onFrame: (frame: NarratorFrame) => void;
			onClose?: (reason: string) => void;
			onError?: (error: Error) => void;
		},
	): EventStream {
		const url = `${this.wsBaseUrl}/ws/narrator?token=${encodeURIComponent(this.token)}`;
		const socket = new WebSocket(url);

		socket.addEventListener("open", () => {
			socket.send(JSON.stringify({ type: "subscribe", narratorIds: [narratorId] }));
		});
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(event.data);
			} catch {
				return;
			}
			// 心跳与订阅确认之类的控制帧没有 narrator 载荷，交给上层自己过滤。
			if (!parsed || typeof parsed !== "object") return;
			handlers.onFrame(parsed as NarratorFrame);
		});
		socket.addEventListener("error", () => {
			handlers.onError?.(new Error("事件流连接出错"));
		});
		socket.addEventListener("close", (event) => {
			handlers.onClose?.(`${event.code} ${event.reason}`.trim());
		});

		return {
			close() {
				socket.close();
			},
			send(message) {
				// readyState 1 = OPEN。连接已断时静默失败，由调用方决定怎么兜底。
				if (socket.readyState !== 1) return false;
				try {
					socket.send(JSON.stringify(message));
					return true;
				} catch {
					return false;
				}
			},
		};
	}
}

export interface EventStream {
	close(): void;
	/** 回传权限决定。返回 false 表示连接已不可用。 */
	send(message: Record<string, unknown>): boolean;
}

/** 模型选项分页 → ACP 需要的简单列表。结构不认识时返回空数组而不是抛错。 */
function parseModelOptions(data: unknown): Array<{ id: string; name: string; description?: string }> {
	if (!data || typeof data !== "object") return [];
	const items = (data as { items?: unknown }).items;
	if (!Array.isArray(items)) return [];
	const out: Array<{ id: string; name: string; description?: string }> = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const row = item as { value?: unknown; label?: unknown; provider?: unknown };
		if (typeof row.value !== "string" || !row.value) continue;
		out.push({
			id: row.value,
			name: typeof row.label === "string" && row.label ? row.label : row.value,
			...(typeof row.provider === "string" && row.provider ? { description: row.provider } : {}),
		});
	}
	return out;
}

/** 斜杠菜单接口 → ACP 的命令列表。 */
function parseCommandList(data: unknown): Array<{ name: string; description: string }> {
	if (!data || typeof data !== "object") return [];
	const commands = (data as { commands?: unknown }).commands;
	if (!Array.isArray(commands)) return [];
	const out: Array<{ name: string; description: string }> = [];
	for (const item of commands) {
		if (!item || typeof item !== "object") continue;
		const row = item as { name?: unknown; description?: unknown };
		if (typeof row.name !== "string" || !row.name) continue;
		out.push({
			name: row.name,
			description: typeof row.description === "string" ? row.description : "",
		});
	}
	return out;
}

/**
 * 导出 JSON → 可重放的消息序列。
 *
 * 导出里正文放在 `content` 数组（text 块），不是 contentText——早期版本有过那个字段，
 * 但当前输出只有块结构。只保留 user / assistant：system 与 epoch 标记重放进编辑器
 * 会变成用户看不懂的噪音。
 */
function parseTranscript(data: unknown): Array<{ role: "user" | "assistant"; text: string }> {
	if (!data || typeof data !== "object") return [];
	const messages = (data as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return [];
	const out: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (const item of messages) {
		if (!item || typeof item !== "object") continue;
		const row = item as { role?: unknown; content?: unknown; contentText?: unknown };
		if (row.role !== "user" && row.role !== "assistant") continue;
		const text =
			typeof row.contentText === "string" && row.contentText.trim()
				? row.contentText
				: extractJsonText(row.content);
		if (!text.trim()) continue;
		out.push({ role: row.role, text });
	}
	return out;
}

/** 从 content 数组里拼出纯文本块。 */
function extractJsonText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const row = block as { type?: unknown; text?: unknown };
		if (row.type === "text" && typeof row.text === "string") parts.push(row.text);
	}
	return parts.join("\n");
}

/** narrator 列表 → ACP 的 session 摘要。 */
function parseNarratorList(
	data: unknown,
	cwd?: string,
): Array<{ id: string; title?: string; cwd?: string }> {
	const items = Array.isArray(data)
		? data
		: data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)
			? (data as { items: unknown[] }).items
			: [];
	const out: Array<{ id: string; title?: string; cwd?: string }> = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const row = item as { id?: unknown; title?: unknown; cwd?: unknown };
		if (typeof row.id !== "string" || !row.id) continue;
		const rowCwd = typeof row.cwd === "string" ? row.cwd : undefined;
		// 按 cwd 过滤是 ACP 的语义：列出"这个项目里的会话"。
		if (cwd && rowCwd && normalizePath(rowCwd) !== normalizePath(cwd)) continue;
		out.push({
			id: row.id,
			...(typeof row.title === "string" && row.title ? { title: row.title } : {}),
			...(rowCwd ? { cwd: rowCwd } : {}),
		});
	}
	return out;
}

/** 路径比较统一分隔符与大小写（Windows 上大小写不敏感）。 */
function normalizePath(path: string): string {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}