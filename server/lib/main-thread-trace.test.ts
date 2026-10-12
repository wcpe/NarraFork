/**
 * 主线程在飞登记表的行为契约。
 *
 * 这个表的全部价值在于"事件循环卡住的那一刻，主线程上有什么"。因此测试重点不是
 * 计时的精确度（那由机器决定），而是三个可能让信号失效的性质：
 *  1. 登记必须收尾——漏一次 endTrace 会让已结束的操作永远留在在飞里，之后每次
 *     lag 都把僵尸条目报成阻塞者；
 *  2. name 必须可聚合——把可变内容放进 name 会让"谁最慢"永远得不出结论；
 *  3. 状态必须有界——否则长时间运行的进程会内存无限增长。
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	beginTrace,
	endTrace,
	resetMainThreadTraceForTest,
	roundMs,
	snapshotMainThreadTrace,
	traced,
} from "./main-thread-trace";

afterEach(() => {
	resetMainThreadTraceForTest();
});

describe("roundMs", () => {
	test("keeps two decimals and never produces -0", () => {
		expect(roundMs(1.23456)).toBe(1.23);
		expect(roundMs(0)).toBe(0);
		expect(Object.is(roundMs(-0.0001), 0)).toBe(true);
	});
});

describe("in-flight registration", () => {
	test("an operation appears in the snapshot while it runs", () => {
		const handle = beginTrace("git:status");
		const snapshot = snapshotMainThreadTrace();
		expect(snapshot.inFlight).toHaveLength(1);
		expect(snapshot.inFlight[0].name).toBe("git:status");
		expect(snapshot.trackedCount).toBe(1);
		endTrace(handle);
	});

	test("ending removes it from in-flight", () => {
		const handle = beginTrace("git:status");
		endTrace(handle);
		const snapshot = snapshotMainThreadTrace();
		expect(snapshot.inFlight).toHaveLength(0);
		expect(snapshot.recent).toHaveLength(1);
		expect(snapshot.recent[0].name).toBe("git:status");
	});

	test("double end is a no-op, not a phantom recent entry", () => {
		const handle = beginTrace("git:status");
		endTrace(handle);
		endTrace(handle);
		endTrace(undefined);
		expect(snapshotMainThreadTrace().recent).toHaveLength(1);
	});

	test("concurrent operations are all tracked, each independently endable", () => {
		const a = beginTrace("git:status");
		const b = beginTrace("db:read");
		const c = beginTrace("git:diff");
		endTrace(b);
		const snapshot = snapshotMainThreadTrace();
		expect(snapshot.inFlight.map((e) => e.name).sort()).toEqual(["git:diff", "git:status"]);
		endTrace(a);
		endTrace(c);
		expect(snapshotMainThreadTrace().inFlight).toHaveLength(0);
	});
});

describe("meta handling", () => {
	test("meta is carried but stays out of the name", () => {
		const handle = beginTrace("git:status", { repo: "huge" });
		const entry = snapshotMainThreadTrace().inFlight[0];
		expect(entry.name).toBe("git:status");
		expect(entry.meta).toEqual({ repo: "huge" });
		endTrace(handle);
	});

	test("an operation without meta omits the field", () => {
		const handle = beginTrace("git:status");
		const entry = snapshotMainThreadTrace().inFlight[0];
		expect(entry).not.toHaveProperty("meta");
		endTrace(handle);
	});
});

describe("slow-operation aggregation", () => {
	test("an operation past its own threshold is counted", async () => {
		// 显式给一个 0 阈值：不必真等 250ms 就能跨越阈值，测试既快又不抖。
		await traced("git:status", async () => {}, { slowThresholdMs: 0 });
		const slow = snapshotMainThreadTrace().slowByCount;
		expect(slow).toHaveLength(1);
		expect(slow[0].name).toBe("git:status");
		expect(slow[0].count).toBe(1);
		expect(slow[0].worstMs).toBeGreaterThanOrEqual(0);
		expect(slow[0].totalMs).toBeGreaterThanOrEqual(slow[0].worstMs);
	});

	test("an operation below the default threshold is not counted at all", async () => {
		// 默认 250ms：微秒级完成的操作不该进慢聚合，否则聚合里全是噪音。
		await traced("git:status", async () => {});
		expect(snapshotMainThreadTrace().slowByCount).toHaveLength(0);
	});

	test("repeats aggregate by name so the worst offender can be identified", async () => {
		for (let i = 0; i < 3; i++) {
			await traced("git:status", async () => {}, { slowThresholdMs: 0 });
		}
		const status = snapshotMainThreadTrace().slowByCount.find((s) => s.name === "git:status");
		expect(status?.count).toBe(3);
	});

	test("aggregation ranks by worst latency, not by call count", async () => {
		for (let i = 0; i < 10; i++) await traced("fast:many", async () => {}, { slowThresholdMs: 0 });
		// 真的慢一档，排序才确定：只看次数的话 fast:many 该排第一，那就证明排序键错了。
		await traced(
			"slow:once",
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
			},
			{ slowThresholdMs: 0 },
		);
		const slow = snapshotMainThreadTrace().slowByCount;
		expect(slow[0].name).toBe("slow:once");
	});
});

describe("traced() wrapper", () => {
	test("returns the wrapped value unchanged", async () => {
		expect(await traced("t", async () => 42)).toBe(42);
		expect(await traced("t", async () => undefined)).toBeUndefined();
	});

	test("closes the registration when the wrapped call throws", async () => {
		await expect(
			traced("t", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(snapshotMainThreadTrace().inFlight).toHaveLength(0);
	});

	test("closes the registration on a synchronous throw too", async () => {
		await expect(
			traced("t", (): Promise<never> => {
				throw new Error("sync boom");
			}),
		).rejects.toThrow("sync boom");
		expect(snapshotMainThreadTrace().inFlight).toHaveLength(0);
	});
});

describe("bounded state", () => {
	test("recent keeps only the most recent entries", () => {
		for (let i = 0; i < 80; i++) {
			const h = beginTrace(`op:${i % 3}`);
			endTrace(h);
		}
		const { recent } = snapshotMainThreadTrace();
		expect(recent.length).toBeLessThanOrEqual(64);
		expect(recent[0].name).toBe("op:1");
	});

	test("in-flight is capped so a runaway producer cannot flood the log", () => {
		for (let i = 0; i < 40; i++) beginTrace(`op:${i}`);
		expect(snapshotMainThreadTrace().inFlight.length).toBeLessThanOrEqual(32);
	});

	test("slow-by-name names stay bounded", async () => {
		for (let i = 0; i < 70; i++) await traced(`unique:${i}`, async () => {});
		expect(snapshotMainThreadTrace().slowByCount.length).toBeLessThanOrEqual(64);
	});

	test("reset clears every collection", async () => {
		const h = beginTrace("op");
		await traced("slow:op", async () => {});
		endTrace(h);
		resetMainThreadTraceForTest();
		const snapshot = snapshotMainThreadTrace();
		expect(snapshot.inFlight).toHaveLength(0);
		expect(snapshot.recent).toHaveLength(0);
		expect(snapshot.slowByCount).toHaveLength(0);
		expect(snapshot.trackedCount).toBe(0);
	});
});
