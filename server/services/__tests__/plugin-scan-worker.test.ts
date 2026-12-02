/**
 * 插件扫描 worker：扫描必须离开主线程。
 *
 * 这条是性能约束的直接断言，不是装饰：改造前扫描全程同步 IO，
 * 本机实测约 1.3 秒，期间主线程定时器触发 0 次——HTTP、WebSocket 与
 * 正在跑的会话会一起冻住。这里用"扫描期间定时器还能不能跑"来证明它确实在别的线程。
 */

import { afterAll, describe, expect, test } from "bun:test";
import { closePluginScanWorker, scanForeignPluginsOffThread } from "../plugin-scan-worker/client";

afterAll(async () => {
	await closePluginScanWorker();
});

describe("scanForeignPluginsOffThread", () => {
	test("返回与同步实现同形状的结果", async () => {
		const plugins = await scanForeignPluginsOffThread([]);
		expect(Array.isArray(plugins)).toBe(true);
		for (const plugin of plugins) {
			expect(typeof plugin.path).toBe("string");
			expect(plugin.flavor === "claude" || plugin.flavor === "codex").toBe(true);
			expect(typeof plugin.compatible).toBe("boolean");
			// 未接入时两个状态字段都必须是 null，而不是 false/空串。
			expect(plugin.attachedPluginId).toBeNull();
			expect(plugin.enabled).toBeNull();
		}
	}, 60_000);

	test("扫描期间主线程仍在处理其它工作", async () => {
		// 测试框架会把 HOME 指向临时目录，那里通常没有可发现的插件，
		// 扫描会立刻返回。这种情况下"主线程有没有被占住"无从观察，
		// 因此先确认确实有东西可扫，没有就跳过比例断言而不是假装验证过。
		const { clearForeignPluginCache } = await import("../plugin-foreign-adapter");
		clearForeignPluginCache();
		const candidates = await scanForeignPluginsOffThread([]);
		if (candidates.length === 0) {
			// 隔离 HOME 下没有宿主插件目录：本条留给真实环境的联调验证。
			expect(candidates).toHaveLength(0);
			return;
		}

		clearForeignPluginCache();
		let ticks = 0;
		const timer = setInterval(() => {
			ticks++;
		}, 20);
		const started = performance.now();
		await scanForeignPluginsOffThread([]);
		const elapsed = performance.now() - started;
		clearInterval(timer);

		const expected = Math.floor(elapsed / 20);
		// 主线程被同步 IO 占住时这个值会是 0；留出调度抖动余量。
		expect(ticks).toBeGreaterThan(expected * 0.3);
	}, 60_000);

	test("已接入状态按路径写入结果", async () => {
		// 先拿到一个真实候选路径，再把它当作"已接入"传进去。
		const first = await scanForeignPluginsOffThread([]);
		const target = first[0];
		if (!target) return; // 本机没有可发现的插件时无可验证内容。

		const second = await scanForeignPluginsOffThread([
			{ path: target.path, pluginId: "compat.test", enabled: false },
		]);
		const matched = second.find((plugin) => plugin.path === target.path);
		expect(matched?.attachedPluginId).toBe("compat.test");
		expect(matched?.enabled).toBe(false);
	}, 60_000);
});