/**
 * 外置插件扫描 worker 入口。
 *
 * 把 `~/.claude` 与 `~/.codex` 的目录扫描搬离主线程。
 * 扫描本身是同步 IO（exists/stat/readdir/readFile），本机实测约 1.3 秒；
 * 放在主线程会把 HTTP、WebSocket 与正在跑的会话一起冻住。
 *
 * 与 `fs-scan-worker` 同样的取舍：这个线程不 import 任何数据库或设置模块，
 * 需要的"已接入插件"列表由主线程随请求传入。
 */

import { parentPort } from "node:worker_threads";
import { type ScanInbound, type ScanResultMessage, type ScanErrorMessage, scanForeignPlugins } from "./protocol";

function post(message: ScanResultMessage | ScanErrorMessage): void {
	parentPort?.postMessage(message);
}

parentPort?.on("message", (message: ScanInbound) => {
	if (!message || message.type !== "scan" || typeof message.requestId !== "string") return;
	try {
		const plugins = scanForeignPlugins(Array.isArray(message.attached) ? message.attached : []);
		post({ type: "result", requestId: message.requestId, plugins });
	} catch (error) {
		post({
			type: "error",
			requestId: message.requestId,
			message: error instanceof Error ? error.message : String(error),
		});
	}
});

// 与其它 worker 一致的就绪信号，客户端据此确认线程已起来。
parentPort?.postMessage({ type: "ready" });