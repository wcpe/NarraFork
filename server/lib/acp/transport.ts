/**
 * ACP 的 stdio 传输：换行分隔的 JSON-RPC。
 *
 * 协议硬性要求（transports 文档）：
 *   - 消息以 `\n` 分隔，正文内不得含未转义的换行（JSON.stringify 已保证）
 *   - stdin 只收合法 ACP 消息，stdout 只写合法 ACP 消息
 *   - 日志只能走 stderr
 *
 * 这一点很关键：往 stdout 打任何调试输出都会污染协议流，让客户端解析失败。
 */

import type { JsonRpcMessage, JsonRpcResponse } from "./protocol";
import { ACP_ERROR } from "./protocol";

export interface AcpTransport {
	/** 写一条消息到 stdout。 */
	write(message: JsonRpcMessage): void;
	/** 注册消息处理器。 */
	onMessage(handler: (message: JsonRpcMessage) => void): void;
	/** 关闭输入流（客户端断开时）。 */
	onClose(handler: () => void): void;
	/** 主动结束进程。 */
	close(): void;
}

/** 默认的 stdio 实现。所有写操作串行，避免并发写导致消息交错。 */
export function createStdioTransport(
	input: NodeJS.ReadableStream = process.stdin,
	output: NodeJS.WritableStream = process.stdout,
): AcpTransport {
	const messageHandlers: Array<(message: JsonRpcMessage) => void> = [];
	const closeHandlers: Array<() => void> = [];

	// 按行切分：缓冲区累积，遇 \n 才交给解析器。
	let buffer = "";
	input.setEncoding?.("utf8");
	input.on("data", (chunk: string) => {
		buffer += chunk;
		let newlineIndex = buffer.indexOf("\n");
		while (newlineIndex >= 0) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (line) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					// 非法 JSON：按 JSON-RPC 规范回 parse error（id 未知用 null）。
					writeMessage(output, {
						jsonrpc: "2.0",
						id: null,
						error: { code: ACP_ERROR.parseError, message: "Parse error" },
					});
					newlineIndex = buffer.indexOf("\n");
					continue;
				}
				for (const handler of messageHandlers) handler(parsed as JsonRpcMessage);
			}
			newlineIndex = buffer.indexOf("\n");
		}
	});

	input.on("close", () => {
		for (const handler of closeHandlers) handler();
	});
	input.on("end", () => {
		for (const handler of closeHandlers) handler();
	});

	return {
		write(message) {
			writeMessage(output, message);
		},
		onMessage(handler) {
			messageHandlers.push(handler);
		},
		onClose(handler) {
			closeHandlers.push(handler);
		},
		close() {
			process.exit(0);
		},
	};
}

function writeMessage(output: NodeJS.WritableStream, message: JsonRpcMessage): void {
	output.write(`${JSON.stringify(message)}\n`);
}

/** 构造一条响应（成功或失败）。 */
export function buildResult(id: string | number, result: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

export function buildError(
	id: string | number | null,
	code: number,
	message: string,
	data?: unknown,
): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}