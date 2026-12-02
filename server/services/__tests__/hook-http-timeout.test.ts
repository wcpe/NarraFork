/**
 * HTTP hook 的超时边界。
 *
 * 回归目标：响应头到达后超时被提前清除，`response.text()` 就再无保护。
 * 一个只发头、不结束 body 的 webhook 会让 hook 永久挂起——而 hook 是护栏路径，
 * 挂住等于会话卡死。这里用一个本地服务器精确复现该形态。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { hookService } from "../hook-service";

/** 只发送响应头、永不结束 body 的服务器。 */
let serverProc: { port: number; stop: () => void } | undefined;

function startHangingServer(): { port: number; stop: () => void } {
	// 用 Bun.serve 手写一个"头到了、body 卡住"的响应。
	const server = Bun.serve({
		port: 0,
		fetch() {
			const stream = new ReadableStream({
				start(controller) {
					// 只发一小段就再也不关闭，模拟卡住的 webhook。
					controller.enqueue(new TextEncoder().encode("{\"partial\":"));
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		},
	});
	return { port: server.port ?? 0, stop: () => server.stop(true) };
}

afterEach(() => {
	serverProc?.stop();
	serverProc = undefined;
});

function httpHookRow(url: string, timeoutSeconds: number) {
	return {
		id: "hook-http-1",
		projectId: null,
		event: "PreToolUse" as const,
		matcher: "*",
		type: "http" as const,
		command: null,
		url,
		headers: null,
		timeout: timeoutSeconds,
		enabled: true,
		sortOrder: 0,
		sourcePluginId: null,
		sourcePluginVersion: null,
		proxyMode: null,
		proxyUrl: null,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	} as never;
}

describe("HTTP hook 的超时保护", () => {
	test("body 不结束时按时超时，而不是永久挂起", async () => {
		serverProc = startHangingServer();
		const started = Date.now();

		// 2 秒超时；修复前这里会一直挂到测试框架超时。
		const result = await hookService.executeHook(
			httpHookRow(`http://127.0.0.1:${serverProc.port}/hook`, 2),
			{
				event: "PreToolUse",
				toolName: "Bash",
				toolInput: {},
				cwd: process.cwd(),
				narratorId: "n1",
			} as never,
		);

		const elapsed = Date.now() - started;
		// 允许一点调度余量，但必须明显小于"永不返回"。
		expect(elapsed).toBeLessThan(10_000);
		// 超时应该体现为 error 结果，而不是被当成成功。
		expect(result.outcome).not.toBe("success");
	}, 20_000);
});