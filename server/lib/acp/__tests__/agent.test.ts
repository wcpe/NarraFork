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
	const stream: EventStream = {
		close: () => calls.push("stream.close"),
		send: (message) => {
			calls.push(`stream.send:${String(message.type)}`);
			return true;
		},
	};
	// 回合结束只由状态决定；默认让测试自行翻成 idle，见下方的 status 字段。
	const state = { status: "running" as "running" | "idle" | "unknown" };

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
		async turnStatus() {
			return state.status;
		},
		// 会话详情的真实来源是服务端；这里给出可预测的默认值。
		async getSessionDetail() {
			return { model: "test-model", permissionMode: "default", status: "idle" };
		},
		async listModels() {
			return [
				{ id: "test-model", name: "Test Model" },
				{ id: "other-model", name: "Other Model" },
			];
		},
		async listCommands() {
			return [];
		},
		async setModel(narratorId: string, model: string) {
			calls.push(`setModel:${narratorId}:${model}`);
		},
		async setPermissionMode(narratorId: string, mode: string) {
			calls.push(`setPermissionMode:${narratorId}:${mode}`);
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
		state,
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
		// 会话恢复已实现，因此如实声明支持。
		expect(response.result.agentCapabilities.loadSession).toBe(true);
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
	test("工具循环中途的 assistant 消息不会结束回合", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls, push, state } = createFakeClient();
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
			params: { sessionId, prompt: [{ type: "text", text: "读一下 a.ts" }] },
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls).toContain("sendMessage:narrator-1:读一下 a.ts");

		// 第 1 个 API 轮：模型说要读文件并发起工具调用。这一轮结束时会有 message 帧，
		// 但整轮对话远未结束——这正是旧实现出错的地方。
		push({
			type: "stream_event",
			narratorId: "narrator-1",
			event: { type: "content_block_delta", delta: { type: "text_delta", text: "我来读取" } },
		});
		push({ type: "message", narratorId: "narrator-1", message: { role: "assistant", id: "m1" } });
		push({ type: "tool_started", narratorId: "narrator-1", toolUseId: "t1", toolName: "Read" });

		// 状态仍是 running，回合必须还没结束。
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(written.find((message) => "id" in message && message.id === 2)).toBeUndefined();

		// 工具跑完，第 2 个 API 轮给出最终回复。
		push({
			type: "stream_event",
			narratorId: "narrator-1",
			event: { type: "content_block_delta", delta: { type: "text_delta", text: "内容是…" } },
		});
		push({ type: "message", narratorId: "narrator-1", message: { role: "assistant", id: "m2" } });

		// 真正的结束信号：narrator 回到空闲。
		state.status = "idle";
		await promptPromise;

		// 两轮文字都应当转发出去，而不是只剩第一个 API 轮。
		const chunks = updatesOf(written).filter((u) => u.sessionUpdate === "agent_message_chunk");
		expect(chunks).toHaveLength(2);
		const response = written.find(
			(message) => "id" in message && message.id === 2,
		) as { result: { stopReason: string } };
		expect(response.result.stopReason).toBe("end_turn");
	}, 20_000);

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
		let status: "running" | "idle" | "unknown" = "running";
		const calls: string[] = [];
		const client = {
			async createNarrator() {
				return { id: "narrator-1" };
			},
			async sendMessage() {
				calls.push("sendMessage");
			},
			async interrupt() {},
			async turnStatus() {
				return status;
			},
			async getSessionDetail() {
				return { model: "test-model", permissionMode: "default", status: "idle" };
			},
			async listModels() {
				return [{ id: "test-model", name: "Test Model" }];
			},
			async listCommands() {
				return [];
			},
			async setModel() {},
			async setPermissionMode() {},
			openEventStream() {
				return { close: () => {}, send: () => true };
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
		status = "idle";
		await promptPromise;

		expect(calls).toContain("sendMessage");
		const response = written.find(
			(message) => "id" in message && message.id === 2,
		) as { result: { stopReason: string } };
		expect(response.result.stopReason).toBe("end_turn");
	}, 15_000);
});
describe("session/new 暴露的模式与配置项", () => {
	test("返回模式状态与模型配置项", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "D:/work/demo", mcpServers: [] },
		});

		// 按 id 找响应：会话建立后可能先发出 available_commands_update 通知。
		const response = written.find((message) => "id" in message && message.id === 1) as {
			result: {
				modes?: { currentModeId: string; availableModes: Array<{ id: string }> };
				configOptions?: Array<{ id: string; currentValue: string; options: unknown[] }>;
			};
		};
		const result = response.result;
		expect(result.modes?.currentModeId).toBe("default");
		// 模式列表必须含 NarraFork 的真实权限模式，否则编辑器无法切换。
		expect(result.modes?.availableModes.map((m) => m.id)).toContain("bypassPermissions");
		expect(result.configOptions?.[0]?.id).toBe("model");
		expect(result.configOptions?.[0]?.options.length).toBeGreaterThan(0);
	});
});

describe("session/set_mode", () => {
	test("切换权限模式并把结果回读给编辑器", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/set_mode",
			params: { sessionId, modeId: "readOnly" },
		});

		expect(calls).toContain("setPermissionMode:narrator-1:readOnly");
		// set_mode 的响应体按协议为空对象。
		const response = written.find((m) => "id" in m && m.id === 2) as { result: unknown };
		expect(response.result).toEqual({});
	});

	test("未知模式给 invalid params", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/set_mode",
			params: { sessionId, modeId: "没这个模式" },
		});

		const response = written[0] as { error: { code: number } };
		expect(response.error.code).toBe(-32602);
	});
});

describe("session/set_config_option", () => {
	test("切换模型并回报新的配置项", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/set_config_option",
			params: { sessionId, configId: "model", value: "other-model" },
		});

		expect(calls).toContain("setModel:narrator-1:other-model");
		const response = written.find((m) => "id" in m && m.id === 2) as {
			result: { configOptions: Array<{ id: string }> };
		};
		expect(response.result.configOptions[0]?.id).toBe("model");
	});

	test("未知配置项给 invalid params", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/set_config_option",
			params: { sessionId, configId: "不存在", value: "x" },
		});

		const response = written[0] as { error: { code: number } };
		expect(response.error.code).toBe(-32602);
	});
});

describe("会话生命周期", () => {
	test("session/load 重放历史并声明模式与配置项", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient() as ReturnType<typeof createFakeClient> & {
			client: NarraForkClient & {
				loadTranscript: () => Promise<Array<{ role: string; text: string }>>;
			};
		};
		// 历史重放来自 loadTranscript。
		(client as unknown as { loadTranscript: () => Promise<unknown> }).loadTranscript = async () => [
			{ role: "user", text: "之前的问题" },
			{ role: "assistant", text: "之前的回答" },
		];
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: 1 },
		});
		const init = written[0] as { result: { agentCapabilities: { loadSession: boolean } } };
		expect(init.result.agentCapabilities.loadSession).toBe(true);
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/load",
			params: { sessionId: "narrator-existing", cwd: "D:/w/d", mcpServers: [] },
		});

		const chunks = updatesOf(written).filter(
			(u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk",
		);
		expect(chunks).toHaveLength(2);
		const response = written.find((m) => "id" in m && m.id === 2) as {
			result: { modes?: { currentModeId: string } };
		};
		expect(response.result.modes?.currentModeId).toBe("default");
	});

	test("session/list 返回会话摘要", async () => {
		const { transport, written } = createFakeTransport();
		const { client } = createFakeClient();
		(client as unknown as { listSessions: () => Promise<unknown> }).listSessions = async () => [
			{ id: "n1", title: "会话一", cwd: "D:/w/d" },
		];
		const agent = new AcpAgent(client, transport);

		await agent.handle({
			jsonrpc: "2.0",
			id: 1,
			method: "session/list",
			params: { cwd: "D:/w/d" },
		});

		const response = written[0] as { result: { sessions: Array<{ sessionId: string; title?: string }> } };
		expect(response.result.sessions[0]?.sessionId).toBe("n1");
		expect(response.result.sessions[0]?.title).toBe("会话一");
	});

	test("session/delete 解除绑定但不报错", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		await agent.handle({
			jsonrpc: "2.0",
			id: 2,
			method: "session/delete",
			params: { sessionId },
		});

		expect(calls).toContain("stream.close");
		const response = written.find((m) => "id" in m && m.id === 2) as { result: unknown };
		expect(response.result).toEqual({});
	});
});

describe("session/request_permission", () => {
	test("把权限请求转成反向请求，并把允许的决定回传给实例", async () => {
		const { transport, written } = createFakeTransport();
		const { client, calls, push } = createFakeClient();
		const agent = new AcpAgent(client, transport);

		await agent.handle({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "D:/w/d" } });
		const sessionId = (written[0] as { result: { sessionId: string } }).result.sessionId;
		written.length = 0;

		// 模拟 NarraFork 弹出权限卡片。
		push({
			type: "permission_request",
			narratorId: "narrator-1",
			request: { id: "req-1", toolName: "Bash", toolUseId: "tu-1", inputJson: { command: "ls" } },
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		// agent 应当发出 session/request_permission 请求。
		const outgoing = written.find(
			(m) => "method" in m && m.method === "session/request_permission",
		) as { id: number; params: { options: Array<{ optionId: string }> } };
		expect(outgoing).toBeTruthy();
		expect(outgoing.params.options.map((o) => o.optionId)).toContain("allow_once");

		// 编辑器选择"允许一次"，响应回来后应回传给实例。
		await agent.handle({
			jsonrpc: "2.0",
			id: outgoing.id,
			result: { outcome: "selected", optionId: "allow_once" },
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(calls.some((c) => c.startsWith("stream.send:permission_decision"))).toBe(true);
	});
});
