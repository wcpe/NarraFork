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
	type SessionUpdate,
} from "./protocol";
import { frameToUpdates, type NarratorFrame } from "./frame-mapper";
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

export class AcpAgent {
	private readonly client: NarraForkClient;
	private readonly transport: AcpTransport;
	private readonly sessions = new Map<string, SessionState>();
	private nextSessionId = 0;

	constructor(client: NarraForkClient, transport: AcpTransport) {
		this.client = client;
		this.transport = transport;
	}

	/** 处理一条入站 JSON-RPC 消息。 */
	async handle(message: JsonRpcMessage): Promise<void> {
		// 本实现只作为 agent，入站只会是请求或通知；对响应直接忽略。
		if ("result" in message || "error" in message) return;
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
					// 通知，按协议不返回任何响应。
					this.cancel(request.params as CancelNotification);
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
	}

	private reply(id: number | string, result: unknown): void {
		this.send(buildResult(id, result));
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
				// 暂不支持恢复旧会话，因此如实声明 false。
				loadSession: false,
				// 图片/音频/内嵌资源都不解析，编辑器据此不会发这类内容块。
				promptCapabilities: { image: false, audio: false, embeddedContext: false },
				mcpCapabilities: { http: false, sse: false },
				// 不声明任何可选 session 方法（list/delete/resume 等）。
				sessionCapabilities: {},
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

		const narrator = await this.client.createNarrator({ cwd, title: `ACP · ${basename(cwd)}` });
		const acpSessionId = `narrafork-${++this.nextSessionId}`;

		// 立即订阅：prompt 之后才订阅会漏掉最早的一批增量。
		const stream = this.client.openEventStream(narrator.id, {
			onFrame: (frame) => this.onFrame(acpSessionId, frame),
			onClose: () => this.onStreamClosed(acpSessionId),
		});

		this.sessions.set(acpSessionId, {
			acpSessionId,
			narratorId: narrator.id,
			cwd,
			stream,
			pending: null,
		});
		return { sessionId: acpSessionId };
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
	private async watchTurnSettled(session: SessionState): Promise<void> {
		// 服务端本次 prompt 的受理是异步的，刚返回时状态可能还没翻到 working；
		// 先等一小会儿再判定，第一次就拿到 idle 不能当作"回合已经结束"。
		await sleep(TURN_IDLE_GRACE_MS);
		while (session.pending) {
			const idle = await this.client.isIdle(session.narratorId);
			if (idle === true) {
				this.finishTurn(session);
				return;
			}
			// null 表示这次读失败，不能据此结束回合，下一轮再试。
			await sleep(TURN_POLL_INTERVAL_MS);
		}
	}

	/** 事件流上的一帧：先转成 ACP 更新转发给编辑器，再判断是否回合结束。 */
	private onFrame(acpSessionId: string, frame: NarratorFrame): void {
		const session = this.sessions.get(acpSessionId);
		if (!session) return;
		// 服务端也会推账号级广播（不带 narratorId）；带了且不是本会话的帧必须丢掉，
		// 否则别的会话的增量会串进这条对话。
		if (frame.narratorId !== undefined && frame.narratorId !== session.narratorId) return;

		for (const update of frameToUpdates(frame)) this.notify(acpSessionId, update);

		// 最终 assistant 消息 = 本回合结束。`partial_discarded` 之类的帧不代表结束，
		// 所以只认这一个类型，避免提前返回一个不完整的回合。
		if (frame.type === "message" && isAssistantMessage(frame.message)) this.finishTurn(session);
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

	private cancel(params: CancelNotification): void {
		const session = this.sessions.get(params?.sessionId);
		if (!session) return;
		if (session.pending) session.pending.cancelled = true;
		// 先让中断请求飞出去，再兑现本地等待；顺序反了会让回合以 end_turn 收尾。
		void this.client.interrupt(session.narratorId).catch(() => {
			// 中断失败也要让当前回合结束，否则编辑器卡住。
			this.finishTurn(session);
		});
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

function isAssistantMessage(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const role = (message as { role?: unknown }).role;
	return role === "assistant";
}

function basename(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? "workspace";
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}