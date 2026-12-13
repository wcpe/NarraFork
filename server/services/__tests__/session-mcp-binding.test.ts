/**
 * 会话级 MCP 绑定。
 *
 * 要验证的核心不是"写进设置了"，而是**只对这个会话生效**：
 * 标记落在 enabledTools 里，其它会话不会因此多出这些 server。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { settings } from "../../lib/settings";
import type { McpServerConfig } from "../../lib/settings/types";
import { bindSessionMcpServers } from "../session-mcp-binding";

let original: McpServerConfig[] | undefined;

beforeEach(() => {
	original = settings.mcpServers;
	settings.mcpServers = [];
});

afterEach(() => {
	settings.mcpServers = original;
});

describe("bindSessionMcpServers", () => {
	test("stdio 声明写入设置并返回会话启用标记", () => {
		const markers = bindSessionMcpServers([
			{ name: "my-mcp", command: "node", args: ["srv.js"], env: { A: "1" } },
		]);

		expect(markers).toEqual(["mcp-server:session.my-mcp"]);
		const written = settings.mcpServers ?? [];
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({
			id: "session.my-mcp",
			name: "my-mcp",
			transport: "stdio",
			command: "node",
			args: ["srv.js"],
			enabled: true,
		});
	});

	test("http 声明按 url 走远程传输", () => {
		const markers = bindSessionMcpServers([{ name: "remote", url: "https://example.com/mcp" }]);
		expect(markers).toEqual(["mcp-server:session.remote"]);
		expect(settings.mcpServers?.[0]).toMatchObject({
			id: "session.remote",
			transport: "streamable-http",
			url: "https://example.com/mcp",
		});
	});

	test("已有条目不被影响，同名覆盖而不是重复追加", () => {
		settings.mcpServers = [
			{ id: "keepme", name: "手配", transport: "stdio", command: "x", enabled: true },
		] as McpServerConfig[];

		bindSessionMcpServers([{ name: "my-mcp", command: "node" }]);
		bindSessionMcpServers([{ name: "my-mcp", command: "bun" }]);

		const written = settings.mcpServers ?? [];
		// 手配的还在，会话声明的只有一条，且命令被新声明覆盖。
		expect(written.map((server) => server.id).sort()).toEqual(["keepme", "session.my-mcp"]);
		expect(written.find((server) => server.id === "session.my-mcp")?.command).toBe("bun");
	});

	test("非法名字被规范成安全 id", () => {
		const markers = bindSessionMcpServers([{ name: "My Server / v2", command: "node" }]);
		expect(markers[0]).toMatch(/^mcp-server:session\.[a-z0-9._-]+$/);
	});

	test("空声明不产生任何写入", () => {
		const markers = bindSessionMcpServers([]);
		expect(markers).toEqual([]);
		expect(settings.mcpServers).toEqual([]);
	});
});