/**
 * AcpAgent 的会话生命周期测试。
 *
 * 用假的客户端和假的传输驱动，不连实例也不写 stdout：
 * 这里要验证的是"ACP 方法调用顺序与回合语义"，把网络和真实进程排除在外才能稳定断言。
 */

import { describe, expect, test } from "bun:test";
import { AcpAgent } from "../agent";
import type { EventStream, NarraForkClient } from "../narrafork-client";
import type { AcpTransport } from "../transport";
import type { JsonRpcMessage } from "../protocol";

/** 记录写出的消息，并允许测试手动注入事件帧。 */
function createFakeTransport() {
	const written: JsonRpcMessage[] = [];
	const transport: AcpTransport = {
		write: (message) => written.push(message),
		onMessage: () => {},
		onClose: () => {},
		close: () => {},
	};
	return { transport, written };
}

/** 假客户端：记住调用，并把事件流句柄暴露给测试。 */
function createFakeClient() {
	const calls: string[] = [];
	let frameHandler: ((frame: Record<string, unknown>) => void) | undefined;
	const stream: EventStream = { close: () => calls.push("stream.close") };

	const client = {
		async createNarrator(input: { cwd: string }) {
			calls.push(`createNarrator:${input.cwd}`);
			return { id: "narrator-1", title: "t" };
		},
		async sendMessage(narratorId: string, message: string) {
			calls.push(`sendMessage:${narratorId}:${message}`);
		},
		async interrupt(narratorId: string) {
			calls.push(`interrupt:${narratorId}`);
		},
		// 兜底轮询在测试里恒为"还在跑"，让事件流保持唯一的结束判定路径。
		async isIdle() {
			return false;
		},
		openEventStream(_narratorId: string, handlers: { onFrame: (frame: never) => void }) {
			calls.push("openEventStream");
			frameHandler = handlers.onFrame as (frame: Record<string, unknown>) => void;
			return stream;
		},
	} as unknown as NarraForkClient;

	return {
		client,
		calls,
		/** 模拟服务端推送一帧。 */
		push: (frame: Record<string, unknown>) => frameHandler?.(frame),
	};
}

/** 取出写出的 session/update 通知里的 update 部分。 */
function updatesOf(written: JsonRpcMessage[]) {
	return written
		.filter(
			(message): message is { jsonrpc: "2.0"; method: string; params: { update: unknown } } =>
				"method" in message && message.method === "session/update",
		)
		.map((message) => message.params.update as { sessionUpdate: string });
}

describe("initialize", () => {
	test("回协议版本与能力，且不声明未实现的可选能力", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: 1 },
		});

		const response = written[0] as { result: { protocolVersion: number; agentCapabilities: Record<string, unknown> } };
		expect(response.result.protocolVersion).toBe(1);
		expect(response.result.agentCapabilities.loadSession).toBe(false);
		// 声明 false 才能让编辑器不发送我们解析不了的内容块。
		expect(response.result.agentCapabilities.promptCapabilities).toEqual({
			image: false,
			audio: false,
			embeddedContext: false,
		});
	});

	test("客户端版本更高时回落到我们支持的版本", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: 99 },
		});

		expect((written[0] as { result: { protocolVersion: number } }).result.protocolVersion).toBe(1);
	});
});

describe("session/new", () => {
	test("建 narrator 并立即订阅事件流", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/new",
			params: { cwd: "D:\\work\\demo" },
		});

		expect(calls).toEqual(["createNarrator:D:\\work\\demo", "openEventStream"]);
		const response = written[0] as { result: { sessionId: string } };
		expect(response.result.sessionId).toBeTruthy();
	});

	test("拒绝相对路径 cwd，并给 invalid params", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 3,
			method: "session/new",
			params: { cwd: "relative/path" },
		});

		const response = written[0] as { error: { code: number } };
		expect(response.error.code).toBe(-32602);
	});
});

describe("session/prompt", () => {
	test("转发文本，把增量转成 update，收到最终消息后返回 end_turn", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls, push } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "D:\\work\\demo" },
		});
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		const promptPromise = agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId, prompt: [{ type: "text", text: "你好" }] },
		});

		// 等消息真正发出去，再模拟服务端推送。
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls).toContain("sendMessage:narrator-1:你好");

		push({
			type: "stream_event",
			narratorId: "narrator-1",
			event: { type: "content_block_delta", delta: { type: "text_delta", text: "在的" } },
		});
		push({ type: "message", narratorId: "narrator-1", message: { role: "assistant", id: "m1" } });

		await promptPromise;

		const updates = updatesOf(written);
		expect(updates.map((update) => update.sessionUpdate)).toEqual(["agent_message_chunk"]);
		const response = written.find(
			(message) => "id" in message && message.id === 2,
		) as { result: { stopReason: string } };
		expect(response.result.stopReason).toBe("end_turn");
	});

	test("别的 narrator 的帧不会串进本会话", async () => {
		const { transport, written } = createFakeTransport();
		const { client, push } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "D:\\work\\demo" },
		});
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		push({
			type: "stream_event",
			narratorId: "narrator-OTHER",
			event: { type: "content_block_delta", delta: { type: "text_delta", text: "不该出现" } },
		});

		expect(updatesOf(written)).toHaveLength(0);
		// 会话仍然可用。
		expect(sessionId).toBeTruthy();
	});

	test("取消后返回 cancelled 而不是 end_turn", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "D:\\work\\demo" },
		});
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;

		const promptPromise = agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId, prompt: [{ type: "text", text: "跑很久" }] },
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		await agent.handle({
			jsonrpc: "2.0",
			method: "session/cancel",
			params: { sessionId },
		} as JsonRpcMessage);

		await promptPromise;

		expect(calls).toContain("interrupt:narrator-1");
		const response = written.find(
			(message) => "id" in message && message.id === 2,
		) as { result: { stopReason: string } };
		expect(response.result.stopReason).toBe("cancelled");
	});

	test("未知会话给出 unknown session 错误码", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 9,
			method: "session/prompt",
			params: { sessionId: "nope", prompt: [{ type: "text", text: "hi" }] },
		});

		const response = written[0] as { error: { code: number } };
		expect(response.error.code).toBe(-32002);
	});
});

describe("回合结束的状态兜底", () => {
	test("服务端一帧都不广播时，靠状态轮询结束回合", async () => {
		const { transport, written } = createFakeTransport();
		// 这个假实例永不推送事件帧，等价于"派发当场失败"的服务端路径。
		let idle = false;
		const calls: string[] = [];
		const client = {
			async createNarrator() {
				return { id: "narrator-1" };
			},
			async sendMessage() {
				calls.push("sendMessage");
			},
			async interrupt() {},
			async isIdle() {
				return idle;
			},
			openEventStream() {
				return { close: () => {} };
			},
		} as unknown as NarraForkClient;

		const agent = new AcpAgent(client, transport);
		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "D:\\work\\demo" },
		});
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		const promptPromise = agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/prompt",
			params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
		});

		// 轮询有起始宽限期，等它过去后再把状态翻成 idle。
		await new Promise((resolve) => setTimeout(resolve, 3_200));
		idle = true;
		await promptPromise;

		expect(calls).toContain("sendMessage");
		const response = written.find(
			(message) => "id" in message && message.id === 2,
		) as { result: { stopReason: string } };
		expect(response.result.stopReason).toBe("end_turn");
	}, 15_000);
});