/**
 * ACP 桥进程的启动入口测试。
 *
 * 只覆盖参数解析这类纯逻辑。真正拉起进程会去连实例，那属于联调脚本的范畴，
 * 放进单元测试只会让 CI 依赖一个正在运行的 NarraFork。
 */

import { describe, expect, test } from "bun:test";
import { parseAcpArgs } from "../acp";

describe("parseAcpArgs", () => {
	test("没有 --acp 时返回 null，交回常规启动流程", () => {
		expect(parseAcpArgs(["bun", "server/index.ts"])).toBeNull();
		expect(parseAcpArgs(["bun", "server/index.ts", "--port=7778"])).toBeNull();
	});

	test("--acp 单独出现时两个覆盖项都是 undefined（走默认地址与令牌文件）", () => {
		expect(parseAcpArgs(["narrafork", "--acp"])).toEqual({ url: undefined, token: undefined });
	});

	test("解析 --url 与 --token", () => {
		expect(
			parseAcpArgs(["narrafork", "--acp", "--url=http://127.0.0.1:8000", "--token=abc"]),
		).toEqual({ url: "http://127.0.0.1:8000", token: "abc" });
	});

	test("空值的参数视同未提供，不会覆盖成空串", () => {
		expect(parseAcpArgs(["narrafork", "--acp", "--token="])).toEqual({
			url: undefined,
			token: undefined,
		});
	});
});