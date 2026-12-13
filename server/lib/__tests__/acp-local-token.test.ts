/**
 * ACP 本地凭据的测试。
 *
 * 重点在两条边界：令牌是持久且稳定的（桥进程不能因为它变化而全体失效），
 * 以及放行条件必须同时满足"回环地址"和"令牌匹配"——少任何一条都是旁路。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureAcpToken,
	getAcpTokenPath,
	isAcpTokenAuthorized,
	readAcpToken,
	regenerateAcpToken,
	resetAcpTokenCacheForTests,
	revealAcpToken,
} from "../acp-local-token";

let dir: string;
let tokenPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nf-acp-token-"));
	tokenPath = join(dir, "acp-token");
	resetAcpTokenCacheForTests();
});

afterEach(() => {
	resetAcpTokenCacheForTests();
	rmSync(dir, { recursive: true, force: true });
});

describe("ensureAcpToken", () => {
	test("首次调用生成令牌并落盘", () => {
		const token = ensureAcpToken(tokenPath);
		expect(token.length).toBeGreaterThan(20);
		expect(readFileSync(tokenPath, "utf8").trim()).toBe(token);
	});

	test("再次调用返回同一个令牌，不重写文件", () => {
		const first = ensureAcpToken(tokenPath);
		const second = ensureAcpToken(tokenPath);
		expect(second).toBe(first);
		// 进程缓存命中时不该有任何写入；这里用修改时间判断。
		const before = statSync(tokenPath).mtimeMs;
		ensureAcpToken(tokenPath);
		expect(statSync(tokenPath).mtimeMs).toBe(before);
	});

	test("已存在的令牌被沿用（服务重启不会让编辑器配置失效）", () => {
		writeFileSync(tokenPath, "preexisting-token\n");
		resetAcpTokenCacheForTests();
		expect(ensureAcpToken(tokenPath)).toBe("preexisting-token");
	});

	test("文件权限收紧到仅属主可读", () => {
		ensureAcpToken(tokenPath);
		// POSIX 上 mode 生效；Windows 上 chmod 是近似的，跳过该断言。
		if (process.platform !== "win32") {
			const mode = statSync(tokenPath).mode & 0o777;
			expect(mode).toBe(0o600);
		}
	});
});

describe("readAcpToken", () => {
	test("没有文件时返回 undefined（桥进程据此报可诊断的错误）", () => {
		expect(readAcpToken(tokenPath)).toBeUndefined();
	});

	test("空白文件视为没有令牌", () => {
		writeFileSync(tokenPath, "   \n\n");
		expect(readAcpToken(tokenPath)).toBeUndefined();
	});

	test("默认路径落在 NarraFork 数据目录内", () => {
		expect(getAcpTokenPath()).toContain("acp-token");
	});
});

describe("isAcpTokenAuthorized", () => {
	const token = "secret-token";

	test("回环地址 + 匹配令牌才放行", () => {
		expect(
			isAcpTokenAuthorized({
				peerIp: "127.0.0.1",
				authorization: `Bearer ${token}`,
				expectedToken: token,
			}),
		).toBe(true);
		expect(
			isAcpTokenAuthorized({
				peerIp: "::1",
				authorization: `Bearer ${token}`,
				expectedToken: token,
			}),
		).toBe(true);
	});

	test("非回环地址一律拒绝，哪怕令牌正确", () => {
		expect(
			isAcpTokenAuthorized({
				peerIp: "10.0.0.5",
				authorization: `Bearer ${token}`,
				expectedToken: token,
			}),
		).toBe(false);
		// 缺 peerIp 同样拒绝：拿不到对端地址不是"当成本机"的理由。
		expect(
			isAcpTokenAuthorized({ peerIp: undefined, authorization: `Bearer ${token}`, expectedToken: token }),
		).toBe(false);
	});

	test("令牌不匹配或缺失时拒绝", () => {
		expect(
			isAcpTokenAuthorized({
				peerIp: "127.0.0.1",
				authorization: "Bearer other",
				expectedToken: token,
			}),
		).toBe(false);
		expect(
			isAcpTokenAuthorized({ peerIp: "127.0.0.1", authorization: null, expectedToken: token }),
		).toBe(false);
		// 服务端还没生成令牌时不存在"空令牌也算过"的路径。
		expect(
			isAcpTokenAuthorized({
				peerIp: "127.0.0.1",
				authorization: "Bearer ",
				expectedToken: undefined,
			}),
		).toBe(false);
	});
});
describe("regenerateAcpToken", () => {
	test("生成新令牌并落盘，旧值不再被接受", () => {
		const oldToken = ensureAcpToken(tokenPath);
		const newToken = regenerateAcpToken(tokenPath);
		expect(newToken).not.toBe(oldToken);
		expect(readFileSync(tokenPath, "utf8").trim()).toBe(newToken);

		// 旧令牌必须立刻失效：鉴权比对的是当前令牌，不是历史值。
		expect(
			isAcpTokenAuthorized({
				peerIp: "127.0.0.1",
				authorization: `Bearer ${oldToken}`,
				expectedToken: revealAcpToken(),
			}),
		).toBe(false);
		expect(
			isAcpTokenAuthorized({
				peerIp: "127.0.0.1",
				authorization: `Bearer ${newToken}`,
				expectedToken: revealAcpToken(),
			}),
		).toBe(true);
	});

	test("没有既有文件时也能直接生成", () => {
		expect(readAcpToken(tokenPath)).toBeUndefined();
		const token = regenerateAcpToken(tokenPath);
		expect(token.length).toBeGreaterThan(20);
		expect(readAcpToken(tokenPath)).toBe(token);
	});
});

describe("revealAcpToken", () => {
	test("返回与文件一致的明文，供设置页展示", () => {
		const token = ensureAcpToken(tokenPath);
		expect(revealAcpToken()).toBe(token);
	});
});
