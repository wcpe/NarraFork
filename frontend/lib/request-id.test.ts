/**
 * request-id.test.ts —— `newRequestId` 必须在**纯 HTTP**（非安全上下文）下也能工作。
 *
 * 这个 bug 的现场是：读者用局域网 IP 打开 NarraFork（`http://192.168.x.x:7778`），
 * 浏览器不提供 `crypto.randomUUID`，于是切换工作目录的对话框直接抛
 * `crypto.randomUUID is not a function` —— 点了没反应，也没有可读的错误。
 *
 * 所以这里两件事都要钉住：
 *   1. 安全上下文下走原生实现；
 *   2. **非安全上下文下不抛错**，并且产出仍是合法 UUID v4 形状
 *      （调用方与后端校验都按字符串处理，形状一致才不会引入第二类问题）。
 */

import { describe, expect, it } from "bun:test";
import { newRequestId } from "./request-id";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("newRequestId", () => {
	it("安全上下文：走原生 crypto.randomUUID", () => {
		const original = globalThis.crypto.randomUUID;
		let called = 0;
		// 临时替换为探针（lib.dom 的类型允许该赋值，故无需 @ts-expect-error）
		globalThis.crypto.randomUUID = () => {
			called++;
			return "11111111-1111-4111-8111-111111111111";
		};
		try {
			const id = newRequestId();
			expect(called).toBe(1);
			expect(id).toBe("11111111-1111-4111-8111-111111111111");
		} finally {
			globalThis.crypto.randomUUID = original;
		}
	});

	it("⚠️ 非安全上下文（无 randomUUID）：不抛错，且仍是合法 UUID v4", () => {
		const original = globalThis.crypto.randomUUID;
		// 模拟纯 HTTP 下的浏览器：属性不存在
		globalThis.crypto.randomUUID = undefined as unknown as typeof original;
		try {
			expect(() => newRequestId()).not.toThrow();
			const id = newRequestId();
			expect(id).toMatch(UUID_V4);
		} finally {
			globalThis.crypto.randomUUID = original;
		}
	});

	it("回退路径仍有足够唯一性（连续 200 次不重复）", () => {
		const original = globalThis.crypto.randomUUID;
		// 强制走回退分支
		globalThis.crypto.randomUUID = undefined as unknown as typeof original;
		try {
			const seen = new Set<string>();
			for (let i = 0; i < 200; i++) seen.add(newRequestId());
			expect(seen.size).toBe(200);
		} finally {
			globalThis.crypto.randomUUID = original;
		}
	});

	it("不超过后端的 128 字符上限", () => {
		// requestId 的契约见 server/lib/validators/workspace-context.ts
		expect(newRequestId().length).toBeLessThanOrEqual(128);
	});
});
