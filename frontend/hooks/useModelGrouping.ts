/**
 * useModelGrouping.ts — 侧栏「按模型分组」的本地开关。
 *
 * 只影响显示顺序：未置顶、且不属于文件夹的顶层会话按模型相邻排列。
 * 刻意不进服务器偏好：上游把 sidebar 的分组偏好标为 RETIRED（改由用户自建
 * 文件夹表达），这里保持前端本地选择，不写回 sort_order，关掉即恢复原顺序。
 */
import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "narrafork:nav-model-grouping";
const EVENT = "narrafork:nav-model-grouping-change";

function readStored(): boolean {
	try {
		return globalThis.localStorage?.getItem(STORAGE_KEY) === "1";
	} catch {
		return false;
	}
}

export function useModelGrouping(): { modelGrouping: boolean; toggleModelGrouping: () => void } {
	const [modelGrouping, setModelGrouping] = useState(readStored);

	useEffect(() => {
		// 同一浏览器的多个标签页共享这个偏好。
		const onChange = () => setModelGrouping(readStored());
		globalThis.addEventListener?.(EVENT, onChange);
		globalThis.addEventListener?.("storage", onChange);
		return () => {
			globalThis.removeEventListener?.(EVENT, onChange);
			globalThis.removeEventListener?.("storage", onChange);
		};
	}, []);

	const toggleModelGrouping = useCallback(() => {
		const next = !readStored();
		try {
			globalThis.localStorage?.setItem(STORAGE_KEY, next ? "1" : "0");
		} catch {
			// 存储不可用时只影响本次会话，不阻断切换。
		}
		setModelGrouping(next);
		globalThis.dispatchEvent?.(new Event(EVENT));
	}, []);

	return { modelGrouping, toggleModelGrouping };
}
