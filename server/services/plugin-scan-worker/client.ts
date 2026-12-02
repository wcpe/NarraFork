/**
 * 外置插件扫描的主线程客户端。
 *
 * 扫描全程同步 IO（本机实测约 1.3 秒），必须离开事件循环；因此这里把
 * `scanForeignPlugins` 交给一个常驻 worker 执行。
 *
 * 复用一个 worker 而不是每次新建：扫描是低频、可串行的操作，
 * 常驻线程省掉了每次 ~几十毫秒的启动成本，也不需要池化管理。
 */

import { randomUUID } from "node:crypto";
import { compiledWorkerSpecifiers, connectCompiledWorker } from "../../lib/compiled-worker";
import { logger } from "../../lib/logger";
import { isCompiledRuntime } from "../../lib/runtime-target";
import {
	type DiscoveredForeignPlugin,
	type ScanErrorMessage,
	type ScanRequestMessage,
	type ScanResultMessage,
	scanForeignPlugins,
} from "./protocol";

/** 扫描的等待上限。1.3 秒是实测值，给足余量应付目录很多或磁盘很慢的机器。 */
const SCAN_TIMEOUT_MS = 30_000;

export function pluginScanWorkerSpecifiers(
	compiled = isCompiledRuntime(),
	moduleUrl = import.meta.url,
): string[] {
	return compiledWorkerSpecifiers(
		"services/plugin-scan-worker/plugin-scan-worker-entry.ts",
		"./plugin-scan-worker-entry.ts",
		moduleUrl,
		compiled,
	);
}

interface PendingScan {
	resolve: (plugins: DiscoveredForeignPlugin[]) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** 常驻 worker 的持有状态；`null` 表示尚未启动或已废弃。 */
interface ScanWorkerState {
	worker: Awaited<ReturnType<typeof connectCompiledWorker>> | null;
	pending: Map<string, PendingScan>;
	/** 启动失败后短暂不再重试，避免每次请求都撞同一个错误。 */
	unavailable: Error | undefined;
	retryAfter: number;
}

const state: ScanWorkerState = { worker: null, pending: new Map(), unavailable: undefined, retryAfter: 0 };

/** 确保 worker 已连接；并发调用共用同一次启动。 */
async function ensureWorker(): Promise<ScanWorkerState["worker"]> {
	if (state.worker) return state.worker;
	if (state.unavailable && Date.now() < state.retryAfter) throw state.unavailable;

	try {
		const connected = await connectCompiledWorker(pluginScanWorkerSpecifiers(), {
			sendPing: false,
			isReady: (message: unknown) => (message as { type?: string })?.type === "ready",
		});
		const { worker } = connected;
		worker.on("message", (message: unknown) => handleMessage(message));
		worker.on("error", (error: Error) => failAll(error));
		worker.on("exit", (code: number) => {
			failAll(new Error(`plugin scan worker exited (code ${code})`));
			state.worker = null;
		});
		state.worker = connected;
		state.unavailable = undefined;
		return connected;
	} catch (error) {
		const wrapped = error instanceof Error ? error : new Error(String(error));
		state.unavailable = wrapped;
		state.retryAfter = Date.now() + 10_000;
		logger.warn("Plugin scan worker unavailable", { error: wrapped.message });
		throw wrapped;
	}
}

function handleMessage(message: unknown): void {
	if (!message || typeof message !== "object") return;
	const payload = message as ScanResultMessage | ScanErrorMessage | { type?: string };
	// 就绪握手没有 requestId。
	if (payload.type === "ready") return;
	const requestId = (payload as { requestId?: string }).requestId;
	if (typeof requestId !== "string") return;
	const pending = state.pending.get(requestId);
	if (!pending) return;
	state.pending.delete(requestId);
	clearTimeout(pending.timer);

	if ((payload as ScanErrorMessage).type === "error") {
		pending.reject(new Error((payload as ScanErrorMessage).message));
		return;
	}
	if ((payload as ScanResultMessage).type === "result") {
		pending.resolve((payload as ScanResultMessage).plugins);
		return;
	}
	pending.reject(new Error("plugin scan worker returned an unexpected message"));
}

function failAll(error: Error): void {
	for (const [, pending] of state.pending) {
		clearTimeout(pending.timer);
		pending.reject(error);
	}
	state.pending.clear();
}

/**
 * 在 worker 里扫描插件目录。
 *
 * worker 起不来时**回退到主线程执行**：让页面能显示结果，比为了不阻塞而报错更有用。
 * 这种回退只在异常路径发生（例如打包产物缺 worker 入口），不会成为常态负载。
 */
export async function scanForeignPluginsOffThread(
	attached: Array<{ path: string; pluginId: string; enabled: boolean }>,
): Promise<DiscoveredForeignPlugin[]> {
	let worker: ScanWorkerState["worker"];
	try {
		worker = await ensureWorker();
	} catch {
		return scanForeignPlugins(attached);
	}
	if (!worker) return scanForeignPlugins(attached);

	const requestId = randomUUID();
	const message: ScanRequestMessage = { type: "scan", requestId, attached };

	return new Promise<DiscoveredForeignPlugin[]>((resolve, reject) => {
		const timer = setTimeout(() => {
			state.pending.delete(requestId);
			reject(new Error("plugin scan worker timed out"));
		}, SCAN_TIMEOUT_MS);
		state.pending.set(requestId, { resolve, reject, timer });
		try {
			worker.worker.postMessage(message);
		} catch (error) {
			state.pending.delete(requestId);
			clearTimeout(timer);
			reject(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

/** 测试与关闭流程用：停掉常驻 worker。 */
export async function closePluginScanWorker(): Promise<void> {
	const current = state.worker;
	state.worker = null;
	failAll(new Error("plugin scan worker closed"));
	await current?.handle.close();
}