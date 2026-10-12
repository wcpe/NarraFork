/**
 * 主线程在飞操作登记表，用于回答"事件循环卡住时到底在跑什么"。
 *
 * 现状：`Event loop lag detected` 只报告 lagMs，看到它的人无法知道那一刻主线程上
 * 有哪些操作正在执行——而任何一条都在主线程里，正是它们把循环堵住的。生产日志里
 * 多个无关接口在同一秒内集体耗时 5 秒（settings/auth/me/plugins/lifecycle 同时完成），
 * 就是一次长阻塞的典型特征，但日志里看不出阻塞者是谁。
 *
 * 做法：给"可能长时间占用主线程的操作"提供一个极便宜的登记入口。begin/end 只是一次
 * Map.set/delete 加一个 performance.now()，远小于一次 git spawn；环形缓冲保留最近
 * N 条已完成记录，让 lag 发生时既能看"此刻在飞"，也能看"刚刚跑完什么"。
 *
 * 这是真正的线程级剖析之外最接近的东西：JS 单线程下无法从另一线程取栈，但登记的
 * 操作名本身（git 子命令、DB 读取、整树扫描）已经足够定位。
 */

/** 在飞操作的登记句柄；`key` 只是内部句柄，调用方无需关心。 */
export interface TraceHandle {
	readonly name: string;
	readonly startedAt: number;
	readonly meta?: Record<string, unknown>;
	/**
	 * 该操作自己的"慢"阈值。
	 *
	 * 生产代码一律留空（用全局默认）。允许显式指定主要是为了让测试不必靠 sleep
	 * 来跨越 250ms 的真实阈值——为了测一个分支而等 250ms 既慢又易抖。
	 * @internal
	 */
	readonly slowThresholdMs?: number;
	/** @internal */
	readonly key: symbol;
}

export interface TraceEntry {
	name: string;
	elapsedMs: number;
	meta?: Record<string, unknown>;
}

export interface MainThreadTraceSnapshot {
	/** 当前在飞操作，按已耗时降序（第一个即最可疑的阻塞者）。 */
	readonly inFlight: TraceEntry[];
	/** 最近完成的若干条，按结束时间降序。 */
	readonly recent: Array<TraceEntry & { endedAt: number }>;
	/** 进程启动以来登记过的操作总数，用于判断登记是否真的接上了。 */
	readonly trackedCount: number;
	/** 超过慢阈值的累计次数（按 name 聚合），用于看谁慢得最多。 */
	readonly slowByCount: Array<{ name: string; count: number; worstMs: number; totalMs: number }>;
}

const MAX_IN_FLIGHT = 32;
const MAX_RECENT = 64;
const MAX_SLOW_NAMES = 64;

/** 耗时超过该值的登记操作会被单独计数，并在快照里按聚合呈现。 */
const DEFAULT_SLOW_THRESHOLD_MS = 250;

const inFlight = new Map<symbol, TraceHandle>();
const recent: Array<TraceHandle & { elapsedMs: number; endedAt: number }> = [];
const slowByName = new Map<string, { count: number; worstMs: number; totalMs: number }>();
let trackedCount = 0;

/** 归一化耗时（保留 2 位小数）。`-0` 被归一为 `0`，避免日志里出现 `-0`。 */
export function roundMs(value: number): number {
	const rounded = Math.round(value * 100) / 100;
	return rounded === 0 ? 0 : rounded;
}

/**
 * 登记一个在飞操作。
 *
 * @param name 简短稳定名称，如 `git:status`、`db:read`。它会被聚合统计，因此不要
 *   把可变内容（路径、id）放进 name——那些属于 meta。
 */
export function beginTrace(
	name: string,
	meta?: Record<string, unknown>,
	slowThresholdMs?: number,
): TraceHandle {
	const key = Symbol(name);
	const handle: TraceHandle = {
		name,
		startedAt: performance.now(),
		...(meta ? { meta } : {}),
		...(slowThresholdMs === undefined ? {} : { slowThresholdMs }),
		key,
	};
	inFlight.set(key, handle);
	trackedCount++;
	return handle;
}

/** 结束登记。重复调用安全；传 undefined 也安全（调用方常写在 finally 里）。 */
export function endTrace(handle: TraceHandle | undefined): void {
	if (!handle) return;
	if (!inFlight.delete(handle.key)) return;
	const elapsedMs = roundMs(performance.now() - handle.startedAt);
	const threshold = handle.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
	recent.push({ ...handle, elapsedMs, endedAt: Date.now() });
	if (recent.length > MAX_RECENT) recent.shift();
	if (elapsedMs >= threshold) {
		const bucket = slowByName.get(handle.name) ?? { count: 0, worstMs: 0, totalMs: 0 };
		bucket.count++;
		bucket.worstMs = Math.max(bucket.worstMs, elapsedMs);
		bucket.totalMs += elapsedMs;
		slowByName.set(handle.name, bucket);
		// 有界：异常多的 name（例如把可变内容误放进 name）不得让 Map 无限增长。
		if (slowByName.size > MAX_SLOW_NAMES) {
			const oldest = slowByName.keys().next().value;
			if (oldest !== undefined) slowByName.delete(oldest);
		}
	}
}

export interface TracedOptions {
	meta?: Record<string, unknown>;
	/** 覆盖全局慢阈值；仅用于测试，生产代码不需要指定。 */
	slowThresholdMs?: number;
}

/**
 * 便捷包装：包住一段可能长时间占用主线程的 await。
 *
 * 用 try/finally 而不是 then/finally，这样同步抛出的路径同样会被收尾——登记表
 * 一旦泄漏就会一直把已结束的操作算进 inFlight，正好毁掉它要提供的信号。
 */
export async function traced<T>(
	name: string,
	run: () => Promise<T>,
	opts?: TracedOptions,
): Promise<T> {
	const handle = beginTrace(name, opts?.meta, opts?.slowThresholdMs);
	try {
		return await run();
	} finally {
		endTrace(handle);
	}
}

/** 当前在飞 + 最近完成 + 慢操作聚合，供 lag 日志与排障端点使用。 */
export function snapshotMainThreadTrace(): MainThreadTraceSnapshot {
	const now = performance.now();
	return {
		inFlight: [...inFlight.values()]
			.map((h) => ({
				name: h.name,
				elapsedMs: roundMs(now - h.startedAt),
				...(h.meta ? { meta: h.meta } : {}),
			}))
			.sort((a, b) => b.elapsedMs - a.elapsedMs)
			.slice(0, MAX_IN_FLIGHT),
		recent: [...recent].reverse().map((r) => ({
			name: r.name,
			elapsedMs: r.elapsedMs,
			endedAt: r.endedAt,
			...(r.meta ? { meta: r.meta } : {}),
		})),
		trackedCount,
		slowByCount: [...slowByName]
			.map(([name, v]) => ({ name, ...v }))
			.sort((a, b) => b.worstMs - a.worstMs)
			.slice(0, 20),
	};
}

/** 测试用：清空登记表与聚合。 */
export function resetMainThreadTraceForTest(): void {
	inFlight.clear();
	recent.length = 0;
	slowByName.clear();
	trackedCount = 0;
}
