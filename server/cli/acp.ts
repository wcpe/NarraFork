/**
 * `narrafork --acp`：作为编辑器的 ACP agent 运行，转发到已运行的 NarraFork 实例。
 *
 * 走 stdio：这是 ACP 唯一定稿的传输。协议要求 stdout 只承载 JSON-RPC 消息，
 * 因此本文件的任何诊断输出都必须走 stderr —— 往 stdout 打一个字符都会让编辑器解析失败。
 *
 * 用法（编辑器侧把它配置成 ACP agent 的启动命令）：
 *   narrafork --acp
 *   narrafork --acp --url=http://127.0.0.1:7778 --token=<acp-token>
 *
 * 默认从 `$NARRAFORK_HOME/acp-token` 读令牌，从设置里取实例端口；
 * 两者都可用参数覆盖，便于实例跑在非默认端口时使用。
 */

import { AcpAgent } from "../lib/acp/agent";
import { createStdioTransport } from "../lib/acp/transport";
import { NarraForkClient } from "../lib/acp/narrafork-client";

export interface AcpCliOptions {
	/** 实例地址；缺省时按设置里的端口拼回环地址。 */
	url?: string;
	/** 显式令牌；缺省读 acp-token 文件。 */
	token?: string;
}

/** 解析 `--acp` 模式相关的参数。返回 null 表示当前进程不是 ACP 模式。 */
export function parseAcpArgs(argv: readonly string[]): AcpCliOptions | null {
	if (!argv.includes("--acp")) return null;
	return {
		url: flagValue(argv, "--url"),
		token: flagValue(argv, "--token"),
	};
}

function flagValue(argv: readonly string[], name: string): string | undefined {
	const prefix = `${name}=`;
	const hit = argv.find((arg) => arg.startsWith(prefix));
	const value = hit?.slice(prefix.length).trim();
	return value ? value : undefined;
}

/** 默认地址：实例在回环上按设置里的端口监听。 */
async function resolveBaseUrl(explicit: string | undefined): Promise<string> {
	if (explicit) return explicit;
	const { settings } = await import("../lib/settings");
	const host = settings.server.host?.trim();
	// 监听在 0.0.0.0 / :: 时客户端仍应连回环，而不是那个通配地址。
	const usableHost = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
	return `http://${usableHost}:${settings.server.port}`;
}

export async function runAcpBridge(options: AcpCliOptions): Promise<void> {
	const baseUrl = await resolveBaseUrl(options.url);
	const client = new NarraForkClient({ baseUrl, token: options.token });
	const transport = createStdioTransport();
	const agent = new AcpAgent(client, transport);

	transport.onMessage((message) => {
		// 不 await：一条消息的处理可以比下一条的到达更慢（prompt 会等到回合结束）。
		void agent.handle(message);
	});
	transport.onClose(() => {
		agent.dispose();
	});

	// stdin 关闭（编辑器退出）时结束进程，不留孤儿。
	const shutdown = () => {
		agent.dispose();
		process.exit(0);
	};
	process.stdin.on("end", shutdown);
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}