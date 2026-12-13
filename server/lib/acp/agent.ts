/**
 * ACP agent 实现：把 ACP 方法映射到已运行 NarraFork 实例。
 *
 * 映射关系：
 *   ACP session     ↔ NarraFork narrator
 *   session/new     → POST /api/narrators + 订阅该 narrator 的事件流
 *   session/prompt  → POST /api/narrators/:id/messages，事件流转成 session/update，
 *                     收到最终 assistant 消息即返回 stopReason
 *   session/cancel  → POST /api/narrators/:id/interrupt
 *
 * 为什么 prompt 要等到底：ACP 的 `session/prompt` 是一个"整回合"语义的请求，
 * 客户端靠它的响应判断这一轮结束。NarraFork 的 HTTP 接口是"接受即返回"，
 * 因此回合结束必须从事件流里判定，而不是靠 HTTP 响应。
 */

import {
	ACP_ERROR,
	ACP_METHODS,
	ACP_PROTOCOL_VERSION,
	type CancelNotification,
	type InitializeRequest,
	type InitializeResponse,
	type JsonRpcMessage,
	type JsonRpcNotification,
	type JsonRpcRequest,
	type NewSessionRequest,
	type NewSessionResponse,
	type PromptRequest,
	type PromptResponse,
	type SessionConfigOption,
	type SessionMode,
	type SessionModeState,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type DeleteSessionRequest,
	type PermissionOption,
	type RequestPermissionOutcome,
	type ToolKind,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SessionUpdate,
} from "./protocol";
import { logger } from "../logger";
import { frameToUpdates, toolKindOf, toolTitle, type NarratorFrame } from "./frame-mapper";
import type { EventStream, NarraForkClient } from "./narrafork-client";
import type { AcpTransport } from "./transport";
import { buildError, buildResult } from "./transport";

/** 一个 ACP 会话在 NarraFork 侧的对应物。 */
interface SessionState {
	acpSessionId: string;
	narratorId: string;
	cwd: string;
	stream: EventStream;
	/** 当前回合的结束信号；非空表示有 prompt 正在等。 */
	pending: PendingTurn | null;
	/** 本回合的起始时刻，用于"从未观察到 running"时判断是否该认定已结束。 */
	turnStartedAt: number;
	/** 会话当前模型；编辑器切换后立即更新，用于回应 set_config_option。 */
	model: string;
	/** 会话当前权限模式，映射为 ACP 的 session mode。 */
	permissionMode: string;
	/** 模型下拉的候选值（一次会话内基本不变，读到后缓存）。 */
	availableModels: Array<{ id: string; name: string; description?: string }> | null;
}

interface PendingTurn {
	/** 收到最终 assistant 消息时兑现。 */
	resolve: () => void;
	/** 取消时兑现，用于把 stopReason 换成 cancelled。 */
	cancelled: boolean;
	timer: ReturnType<typeof setTimeout>;
}

/** 单回合的兜底上限：没有它，一个丢失的结束帧会让 prompt 永远挂着。 */
const TURN_TIMEOUT_MS = 30 * 60_000;

/**
 * 状态轮询的开始延迟与间隔。
 *
 * 延迟是必要的：`sendMessage` 只是受理，服务端还没把状态翻成 working，
 * 立刻查询会读到上一轮的 idle 并误判本回合已经结束。
 */
const TURN_IDLE_GRACE_MS = 3_000;
const TURN_POLL_INTERVAL_MS = 2_000;

/**
 * NarraFork 权限模式 → ACP 会话模式。
 *
 * 这两件事本来就是同一件事：决定 agent 能不能直接改文件、跑命令。
 * id 直接用 NarraFork 的值，切换时无需再翻译一遍。
 */
const SESSION_MODES: SessionMode[] = [
	{ id: "default", name: "默认", description: "改动与命令执行前需要确认" },
	{ id: "acceptEdits", name: "自动接受编辑", description: "文件修改不再逐次确认" },
	{ id: "readOnly", name: "只读", description: "只查看与分析，不修改任何文件" },
	{ id: "dontAsk", name: "不再询问", description: "按已配置的规则自动放行" },
	{ id: "bypassPermissions", name: "跳过确认", description: "不再请求权限（谨慎使用）" },
];

/** 会话配置里模型那一项的 id。 */
const MODEL_CONFIG_ID = "model";

/**
 * 权限请求等编辑器回应的时间上限。
 *
 * 用户可能正在别处、或把卡片关掉了；没有上限会让工具永远停在"等一个决定"。
 * 超时按拒绝处理——宁可让这一步失败，也不让整个回合无声地挂住。
 */
const PERMISSION_REQUEST_TIMEOUT_MS = 10 * 60_000;

export class AcpAgent {
	private readonly client: NarraForkClient;
	private readonly transport: AcpTransport;
	private readonly sessions = new Map<string, SessionState>();
	private nextSessionId = 0;
	/** agent → client 请求的等待表（目前只有 session/request_permission）。 */
	private readonly pendingRequests = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	private nextRequestId = 1;

	constructor(client: NarraForkClient, transport: AcpTransport) {
		this.client = client;
		this.transport = transport;
	}

	/** 处理一条入站 JSON-RPC 消息。 */
	async handle(message: JsonRpcMessage): Promise<void> {
		// agent → client 请求的响应：交给等待中的调用方，不当作新方法处理。
		if ("result" in message || "error" in message) {
			const id = (message as { id?: number | string }).id;
			if (id === undefined) return;
			const pending = this.pendingRequests.get(String(id));
			if (!pending) return;
			this.pendingRequests.delete(String(id));
			if ("error" in message) pending.reject(new Error(JSON.stringify(message.error)));
			else pending.resolve((message as { result: unknown }).result);
			return;
		}
		const request = message as JsonRpcRequest | JsonRpcNotification;
		const hasId = "id" in request && request.id !== undefined;

		try {
			switch (request.method) {
				case ACP_METHODS.initialize: {
					const result = this.initialize(request.params as InitializeRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.newSession: {
					const result = await this.newSession(request.params as NewSessionRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.prompt: {
					const result = await this.prompt(request.params as PromptRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.cancel: {
					// 通知，按协议不返回任何响应；但必须把中断做完再让回合结束。
					await this.cancel(request.params as CancelNotification);
					return;
				}
				case ACP_METHODS.load: {
					const result = await this.loadSession(request.params as LoadSessionRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.resume: {
					const result = await this.resumeSession(request.params as ResumeSessionRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.list: {
					const result = await this.listSessions(request.params as ListSessionsRequest);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				case ACP_METHODS.delete: {
					await this.deleteSession(request.params as DeleteSessionRequest);
					if (hasId) this.reply(request.id as number | string, {});
					return;
				}
				case ACP_METHODS.setMode: {
					await this.setMode(request.params as SetSessionModeRequest);
					// 协议里 set_mode 的响应体为空对象。
					if (hasId) this.reply(request.id as number | string, {});
					return;
				}
				case ACP_METHODS.setConfigOption: {
					const result = await this.setConfigOption(
						request.params as SetSessionConfigOptionRequest,
					);
					if (hasId) this.reply(request.id as number | string, result);
					return;
				}
				default: {
					if (hasId)
						this.send(
							buildError(
								request.id as number | string,
								ACP_ERROR.methodNotFound,
								`Method not found: ${request.method}`,
							),
						);
					return;
				}
			}
		} catch (error) {
			if (hasId)
				this.send(
					buildError(
						request.id as number | string,
						error instanceof AcpRpcError ? error.code : ACP_ERROR.internalError,
						error instanceof Error ? error.message : String(error),
					),
				);
		}
	}

	/** 关闭所有事件流；传输层断开时调用。 */
	dispose(): void {
		for (const session of this.sessions.values()) {
			session.pending?.timer && clearTimeout(session.pending.timer);
			session.stream.close();
		}
		this.sessions.clear();
		// 未兑现的 agent → client 请求跟着传输一起作废，否则它们的超时会拖住进程退出。
		for (const [, pending] of this.pendingRequests)
			pending.reject(new Error("ACP transport closed"));
		this.pendingRequests.clear();
	}

	private reply(id: number | string, result: unknown): void {
		this.send(buildResult(id, result));
	}

	/**
	 * 发一条 agent → client 请求并等它的响应。
	 *
	 * 必须带超时：编辑器可能不弹卡片（例如用户关掉了那个面板），
	 * 没有超时的话等待表会一直挂着一个永不兑现的 Promise。
	 */
	private request(
		_sessionId: string,
		method: string,
		params: Record<string, unknown>,
		timeoutMs = PERMISSION_REQUEST_TIMEOUT_MS,
	): Promise<unknown> {
		const id = this.nextRequestId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pendingRequests.delete(String(id)))
					reject(new Error(`${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pendingRequests.set(String(id), {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	private send(message: JsonRpcMessage): void {
		this.transport.write(message);
	}

	/** agent → client 的 session/update 通知。 */
	private notify(sessionId: string, update: SessionUpdate): void {
		const notification: JsonRpcNotification = {
			jsonrpc: "2.0",
			method: ACP_METHODS.update,
			params: { sessionId, update },
		};
		this.send(notification);
	}

	private initialize(params: InitializeRequest): InitializeResponse {
		// 版本协商：客户端要的版本不高于我们支持的，就按客户端的来。
		const requested = params?.protocolVersion ?? ACP_PROTOCOL_VERSION;
		const protocolVersion = Math.min(requested, ACP_PROTOCOL_VERSION);
		return {
			protocolVersion,
			agentCapabilities: {
				// 支持从已有会话恢复（重放历史）。
				loadSession: true,
				// 图片/音频/内嵌资源都不解析，编辑器据此不会发这类内容块。
				promptCapabilities: { image: false, audio: false, embeddedContext: false },
				// 编辑器可以把 MCP server 交给会话使用；两种传输都支持。
				mcpCapabilities: { http: true, sse: true },
				// list 与 delete 是可选能力，必须显式声明编辑器才会调用。
				sessionCapabilities: { list: {}, delete: {} },
			},
			agentInfo: { name: "narrafork-acp", title: "NarraFork", version: "1.0.0" },
			authMethods: [],
		};
	}

	private async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		const cwd = params?.cwd?.trim();
		if (!cwd) throw new AcpRpcError(ACP_ERROR.invalidParams, "cwd is required");
		// 协议要求绝对路径；形状校验只是把明显错误早点报回来。
		if (!/^([A-Za-z]:[\\/]|[\\/])/.test(cwd))
			throw new AcpRpcError(ACP_ERROR.invalidParams, "cwd must be an absolute path");

		// 编辑器声明的 MCP server 随会话一起启用（服务端会写进实例设置，
		// 并在本会话的 enabledTools 里打标记，因此其它会话看不到它们）。
		const mcp = normalizeMcpServers(params?.mcpServers);

		const narrator = await this.client.createNarrator({
			cwd,
			title: `ACP · ${basename(cwd)}`,
			...(mcp.length > 0 ? { mcpServers: mcp } : {}),
		});
		const acpSessionId = `narrafork-${++this.nextSessionId}`;

		// 立即订阅：prompt 之后才订阅会漏掉最早的一批增量。
		const stream = this.client.openEventStream(narrator.id, {
			onFrame: (frame) => this.onFrame(acpSessionId, frame),
			onClose: () => this.onStreamClosed(acpSessionId),
		});

		// 会话真实状态以服务端为准，不在本地臆造默认值。
		const detail = await this.client.getSessionDetail(narrator.id);
		const permissionMode = detail?.permissionMode ?? "default";
		const model = detail?.model ?? "";

		const session: SessionState = {
			acpSessionId,
			narratorId: narrator.id,
			cwd,
			stream,
			pending: null,
			turnStartedAt: 0,
			model,
			permissionMode,
			availableModels: null,
		};
		this.sessions.set(acpSessionId, session);

		// 斜杠命令与技能表：编辑器据此渲染 / 菜单。
		void this.pushAvailableCommands(session);

		return {
			sessionId: acpSessionId,
			modes: this.modeState(session),
			configOptions: await this.configOptions(session),
		};
	}

	/** 当前的模式状态，供 newSession 与 set_mode 复用。 */
	private modeState(session: SessionState): SessionModeState {
		return {
			currentModeId: session.permissionMode,
			availableModes: SESSION_MODES,
		};
	}

	/**
	 * 会话的配置项。
	 *
	 * 模型列表按需读取并缓存：一个会话内基本不变，而每次 newSession 都拉一遍
	 * 会拖慢编辑器打开会话的速度。
	 */
	private async configOptions(session: SessionState): Promise<SessionConfigOption[]> {
		if (!session.availableModels) session.availableModels = await this.client.listModels();
		const options = session.availableModels.map((entry) => ({
			value: entry.id,
			name: entry.name,
			...(entry.description ? { description: entry.description } : {}),
		}));
		// 没有候选就没有可选项；返回空数组比返回一个空下拉更诚实。
		if (options.length === 0) return [];
		return [
			{
				id: MODEL_CONFIG_ID,
				name: "模型",
				description: "本会话使用的模型",
				currentValue: session.model || options[0].value,
				options,
			},
		];
	}

	/** 切换会话模式（= NarraFork 权限模式）。 */
	private async setMode(params: SetSessionModeRequest): Promise<void> {
		const session = this.requireSession(params?.sessionId);
		const modeId = params?.modeId;
		if (!SESSION_MODES.some((mode) => mode.id === modeId))
			throw new AcpRpcError(ACP_ERROR.invalidParams, `Unknown mode: ${modeId}`);

		await this.client.setPermissionMode(session.narratorId, modeId);
		// 以服务端回读为准：某些会话（如 ask-in-passing）会被拒绝切换。
		const detail = await this.client.getSessionDetail(session.narratorId);
		session.permissionMode = detail?.permissionMode ?? session.permissionMode;
	}

	/** 切换会话配置项（目前只有模型）。 */
	private async setConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		const session = this.requireSession(params?.sessionId);
		if (params?.configId !== MODEL_CONFIG_ID)
			throw new AcpRpcError(ACP_ERROR.invalidParams, `Unknown config option: ${params?.configId}`);
		if (typeof params.value !== "string" || !params.value.trim())
			throw new AcpRpcError(ACP_ERROR.invalidParams, "Model value must be a non-empty string");

		await this.client.setModel(session.narratorId, params.value);
		const detail = await this.client.getSessionDetail(session.narratorId);
		session.model = detail?.model ?? params.value;

		return { configOptions: await this.configOptions(session) };
	}

	/** 把斜杠命令推给编辑器（available_commands_update）。 */
	private async pushAvailableCommands(session: SessionState): Promise<void> {
		try {
			const commands = await this.client.listCommands(session.narratorId);
			if (commands.length === 0) return;
			this.notify(session.acpSessionId, {
				sessionUpdate: "available_commands_update",
				availableCommands: commands.map((command) => ({
					name: command.name,
					description: command.description || command.name,
				})),
			});
		} catch {
			// 命令表读不到不影响对话，静默跳过。
		}
	}

	/**
	 * session/load：恢复一个已有会话，并把历史重放给编辑器。
	 *
	 * sessionId 直接用 NarraFork 的 narrator id：这样"ACP sessionId"就是一个
	 * 稳定的、跨进程有效的标识，桥进程重启后编辑器仍能把它拿回来。
	 * 新建会话时两者不同名（`narrafork-N`），因此这里两种形式都接受。
	 */
	private async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		const session = this.attachExistingSession(params?.sessionId, params?.cwd);
		// 重放历史：编辑器靠这些 user_message_chunk 还原对话，否则打开就是空的。
		const transcript = await this.client.loadTranscript(session.narratorId);
		for (const message of transcript) {
			this.notify(session.acpSessionId, {
				sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
				content: { type: "text", text: message.text },
			});
		}
		void this.pushAvailableCommands(session);
		return {
			modes: this.modeState(session),
			configOptions: await this.configOptions(session),
		};
	}

	/**
	 * session/resume：恢复会话但不重放历史。
	 *
	 * 与 load 的差别只在"要不要历史"：有些客户端自己缓存了对话，只需要重新拿到
	 * 会话的控制权（模式、模型、事件流）。
	 */
	private async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		const session = this.attachExistingSession(params?.sessionId, params?.cwd);
		void this.pushAvailableCommands(session);
		return {
			modes: this.modeState(session),
			configOptions: await this.configOptions(session),
		};
	}

	/**
	 * 把 ACP sessionId 绑定到一个已有的 narrator。
	 *
	 * 已经绑定过的直接复用（不能重复开事件流，否则同一帧会被转发两次）。
	 */
	private attachExistingSession(sessionId: string | undefined, cwd: string | undefined): SessionState {
		if (!sessionId) throw new AcpRpcError(ACP_ERROR.invalidParams, "sessionId is required");

		const existing = this.sessions.get(sessionId);
		if (existing) return existing;

		// 未在本进程绑定过：把 sessionId 当作 narrator id 直接订阅。
		const stream = this.client.openEventStream(sessionId, {
			onFrame: (frame) => this.onFrame(sessionId, frame),
			onClose: () => this.onStreamClosed(sessionId),
		});
		const session: SessionState = {
			acpSessionId: sessionId,
			narratorId: sessionId,
			cwd: cwd ?? "",
			stream,
			pending: null,
			turnStartedAt: 0,
			model: "",
			permissionMode: "default",
			availableModels: null,
		};
		this.sessions.set(sessionId, session);
		// 真实状态异步补齐：调用方拿到的是立即可用的会话，模式/模型随后以回读为准。
		void this.refreshSessionState(session);
		return session;
	}

	/** 从服务端回读模型与权限模式，覆盖本地默认值。 */
	private async refreshSessionState(session: SessionState): Promise<void> {
		const detail = await this.client.getSessionDetail(session.narratorId);
		if (!detail) return;
		if (detail.permissionMode) session.permissionMode = detail.permissionMode;
		if (detail.model) session.model = detail.model;
	}

	/** session/list：列出该工作目录下的会话。 */
	private async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		const cwd = params?.cwd?.trim();
		const sessions = await this.client.listSessions(cwd);
		return {
			sessions: sessions.map((session) => ({
				sessionId: session.id,
				cwd: session.cwd ?? cwd ?? "",
				...(session.title ? { title: session.title } : {}),
			})),
			nextCursor: null,
		};
	}

	/**
	 * session/delete：断开并移出本进程的会话表。
	 *
	 * 只解除桥进程侧的绑定，不删除 NarraFork 里的会话——那是一个有历史、可回滚的
	 * 实体，不该因为编辑器关掉一个标签页就被删掉。要真删请到网页端操作。
	 */
	private async deleteSession(params: DeleteSessionRequest): Promise<void> {
		const sessionId = params?.sessionId;
		if (!sessionId) throw new AcpRpcError(ACP_ERROR.invalidParams, "sessionId is required");
		const session = this.sessions.get(sessionId);
		if (!session) return;
		this.finishTurn(session);
		session.stream.close();
		this.sessions.delete(sessionId);
	}

	private async prompt(params: PromptRequest): Promise<PromptResponse> {
		const session = this.requireSession(params?.sessionId);
		const text = extractText(params?.prompt);
		if (!text.trim()) return { stopReason: "end_turn" };

		// 同一会话不允许两个回合并发：ACP 的对话是单线程语义。
		if (session.pending)
			throw new AcpRpcError(ACP_ERROR.invalidRequest, "This session already has a turn in progress");

		// 让回合的兑现值直接带上"是否被取消"，这样 prompt 不必回头看会话状态。
		let turn: PendingTurn | null = null;
		const settled = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				// 兜底：结束帧丢了也不能让编辑器的转圈永不停止。
				if (session.pending) session.pending = null;
				resolve(false);
			}, TURN_TIMEOUT_MS);
			turn = {
				resolve: () => resolve(turn?.cancelled === true),
				cancelled: false,
				timer,
			};
			session.pending = turn;
			session.turnStartedAt = Date.now();
		});

		try {
			await this.client.sendMessage(session.narratorId, text);
		} catch (error) {
			this.finishTurn(session);
			throw error;
		}

		// 事件流为主路径；状态轮询只负责补上"服务端没广播帧"的那种结束（见 watchTurnSettled）。
		void this.watchTurnSettled(session);
		const cancelled = await settled;
		return { stopReason: cancelled ? "cancelled" : "end_turn" };
	}

	/**
	 * 轮询 narrator 状态，作为回合结束的兜底。
	 *
	 * 为什么需要它：NarraFork 有些失败路径只写日志不广播任何帧——最典型的是
	 * "没有配置默认模型"，消息派发当场失败，WS 上一条事件都不会有。
	 * 只靠事件驱动的话，编辑器的这一轮就永远不结束。
	 *
	 * 只在有回合并进行时轮询，且间隔远大于一次回合的正常耗时，避免给实例增加无谓读请求。
	 */
	/**
	 * 等回合结束。
	 *
	 * 判据只有一个：narrator 回到空闲。
	 *
	 * 为什么不用事件帧判定：`assistant_message` 是**每个 API 轮次**都发的（见
	 * lib/agent/loop.ts 的 "on every turn"）。NarraFork 一轮用户对话在有工具调用时
	 * 包含多个 API 轮次——模型说要读文件、工具执行、模型继续——把第一条 assistant
	 * 消息当成整轮结束，会让回合在工具刚发起时就"完成"，编辑器还会以为工具后的
	 * 内容不会来了。
	 *
	 * 状态轮询同时覆盖了"服务端不广播任何帧"的失败路径（最典型是没有配置默认模型，
	 * 派发当场失败），那条路径上事件流永远是空的。
	 */
	private async watchTurnSettled(session: SessionState): Promise<void> {
		// 先等一小会儿让服务端把状态翻到 working。刚受理的消息还没进入运行态时，
		// 立即查询会读到上一轮留下的 idle，从而误判"本回合已经结束"。
		await sleep(TURN_IDLE_GRACE_MS);

		// 必须先观察到过一次 running，之后读到的 idle 才可信：
		// 有些回合（极短的回复）可能在第一次轮询前就已经跑完，此时直接判 idle 是对的；
		// 但如果从未观察到 running 却一直 idle，那更可能是受理还没生效，不能急着结束。
		let sawRunning = false;
		while (session.pending) {
			const status = await this.client.turnStatus(session.narratorId);
			if (status === null) {
				// 读失败：不能据此结束回合，下一轮再试。
			} else if (status === "running") {
				sawRunning = true;
			} else if (status === "idle") {
				if (sawRunning || Date.now() - session.turnStartedAt >= TURN_IDLE_GRACE_MS) {
					this.finishTurn(session);
					return;
				}
			}
			await sleep(TURN_POLL_INTERVAL_MS);
		}
	}

	/** 事件流上的一帧：只负责转成 ACP 更新转发给编辑器。 */
	private onFrame(acpSessionId: string, frame: NarratorFrame): void {
		const session = this.sessions.get(acpSessionId);
		if (!session) return;
		// 服务端也会推账号级广播（不带 narratorId）；带了且不是本会话的帧必须丢掉，
		// 否则别的会话的增量会串进这条对话。
		if (frame.narratorId !== undefined && frame.narratorId !== session.narratorId) return;

		// 权限请求要单独处理：它的回应不是 session/update，而是一次反向 RPC。
		if (frame.type === "permission_request") {
			void this.forwardPermissionRequest(session, frame);
			return;
		}

		for (const update of frameToUpdates(frame)) this.notify(acpSessionId, update);
		// 回合结束不在这里判定：`message` / `assistant_message` 每个 API 轮次都会来，
		// 见 watchTurnSettled 的说明。结束与否只由 narrator 状态决定。
	}

	/**
	 * 把 NarraFork 的权限请求转成 ACP 的 `session/request_permission`。
	 *
	 * 这是整条链路上唯一的 agent → client 请求：编辑器弹卡片，用户选择后作为本次
	 * 请求的响应回来。收到的决定再用 `permission_decision` 帧回传给 NarraFork。
	 *
	 * 失败时统一按拒绝处理：让工具停在"等一个不会来的决定"上比拒绝更糟。
	 */
	private async forwardPermissionRequest(
		session: SessionState,
		frame: NarratorFrame,
	): Promise<void> {
		const request = frame.request as
			| { id?: string; toolName?: string; toolUseId?: string; inputJson?: unknown }
			| undefined;
		const requestId = request?.id;
		if (!requestId) return;

		const options: PermissionOption[] = [
			{ optionId: "allow_once", name: "允许一次", kind: "allow_once" },
			{ optionId: "allow_always", name: "本会话内始终允许", kind: "allow_always" },
			{ optionId: "reject_once", name: "拒绝", kind: "reject_once" },
		];

		let outcome: RequestPermissionOutcome;
		try {
			const response = (await this.request(session.acpSessionId, ACP_METHODS.requestPermission, {
				sessionId: session.acpSessionId,
				toolCall: {
					toolCallId: request?.toolUseId ?? requestId,
					title: toolTitle(request?.toolName, request?.inputJson),
					...(request?.toolName ? { name: request.toolName } : {}),
					kind: toolKindOf(request?.toolName ?? ""),
				},
				options,
			})) as { outcome?: RequestPermissionOutcome } | undefined;
			outcome = response?.outcome ?? { outcome: "cancelled" };
		} catch (error) {
			logger.warn("ACP permission request failed; denying to avoid a stuck turn", {
				error: error instanceof Error ? error.message : String(error),
			});
			outcome = { outcome: "cancelled" };
		}

		// cancelled 与 reject 在 NarraFork 侧都是"不允许"。
		const allow = outcome.outcome === "selected" && outcome.optionId.startsWith("allow");
		session.stream.send({
			type: "permission_decision",
			requestId,
			decision: allow ? "allow" : "deny",
			...(allow ? {} : { message: "用户在编辑器中拒绝了该操作" }),
		});
	}

	private onStreamClosed(acpSessionId: string): void {
		const session = this.sessions.get(acpSessionId);
		if (!session) return;
		// 连接断了，回合不可能再收到结束帧；把它兑现掉，编辑器才不会永远转圈。
		this.finishTurn(session);
	}

	private finishTurn(session: SessionState): void {
		const pending = session.pending;
		if (!pending) return;
		session.pending = null;
		clearTimeout(pending.timer);
		pending.resolve();
	}

	/**
	 * 取消当前回合。
	 *
	 * 必须先让实例真正停下来再把本地等待兑现：先兑现的话编辑器立刻拿到 `cancelled`，
	 * 而 NarraFork 那边还在生成，后续帧会继续推给一个"已经结束"的会话。
	 * 因此这里等中断请求返回（失败也照样结束，绝不把编辑器卡住）。
	 */
	private async cancel(params: CancelNotification): Promise<void> {
		const session = this.sessions.get(params?.sessionId);
		if (!session) return;
		if (session.pending) session.pending.cancelled = true;
		try {
			await this.client.interrupt(session.narratorId);
		} catch {
			// 中断失败也要结束本地回合，否则编辑器永远转圈。
		}
		this.finishTurn(session);
	}
	private requireSession(sessionId: string | undefined): SessionState {
		const session = sessionId ? this.sessions.get(sessionId) : undefined;
		if (!session) throw new AcpRpcError(ACP_ERROR.unknownSession, `Unknown session: ${sessionId}`);
		return session;
	}
}

/** 带 JSON-RPC 错误码的内部异常。 */
class AcpRpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = "AcpRpcError";
	}
}

/** 从 ACP 内容块里取纯文本（基线要求支持 text 与 resource_link）。 */
function extractText(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			const candidate = block as { type?: string; text?: string; uri?: string; name?: string };
			if (candidate.type === "text") return candidate.text ?? "";
			// 资源链接没有正文，但把 URI 交给模型比丢弃更有用。
			if (candidate.type === "resource_link" && candidate.uri)
				return `[${candidate.name ?? candidate.uri}](${candidate.uri})`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}


function basename(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? "workspace";
}

/**
 * 归一化编辑器传来的 MCP 声明。
 *
 * 注意能力边界：NarraFork 的 MCP server 是**实例级设置**（`settings.mcpServers`），
 * 会话只能通过 `enabledTools` 选择启用哪些，而目前没有把它写进新建会话的接口。
 * 因此这里只做形状校验并保留原样——不假装"已经接入"，那样只会让编辑器里
 * 一个永远不出现的工具看起来像程序坏了。
 *
 * 返回结果交给调用方，用于生成诊断。
 */
function normalizeMcpServers(value: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(value)) return [];
	const out: Array<Record<string, unknown>> = [];
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		// 有 command（stdio）或 url（http/sse）才算一条有效声明。
		const hasStdio = typeof row.command === "string" && row.command.trim();
		const hasRemote = typeof row.url === "string" && row.url.trim();
		if (!hasStdio && !hasRemote) continue;
		// 服务端要求 name 必填；协议里它有，但缺失时按命令名兜底，
		// 免得因为一个展示字段让整条声明被拒。
		const name =
			typeof row.name === "string" && row.name.trim()
				? row.name.trim()
				: hasStdio
					? String(row.command).trim()
					: String(row.url).trim();
		out.push({ ...row, name });
	}
	return out;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}