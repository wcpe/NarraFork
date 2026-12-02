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
	async createNarrator(input: { cwd: string; title?: string; model?: string }): Promise<NarratorSummary> {
		return this.request<NarratorSummary>("/api/narrators", {
			method: "POST",
			body: JSON.stringify({
				title: input.title,
				cwd: input.cwd,
				...(input.model ? { model: input.model } : {}),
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

	/**
	 * 该 narrator 当前是否空转。
	 *
	 * 用来兜底回合结束判定：服务端有些失败路径（例如没有配置默认模型导致派发立即失败）
	 * 只写日志、不广播任何帧，纯事件驱动的桥进程就永远等不到结束信号。
	 * 读不到状态时返回 null，让调用方区别"未知"和"确实在跑"。
	 */
	async isIdle(narratorId: string): Promise<boolean | null> {
		try {
			const detail = await this.request<{ status?: string }>(
				`/api/narrators/${encodeURIComponent(narratorId)}`,
			);
			if (typeof detail?.status !== "string") return null;
			return detail.status !== "working" && detail.status !== "waiting";
		} catch {
			return null;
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
		};
	}
}

export interface EventStream {
	close(): void;
}