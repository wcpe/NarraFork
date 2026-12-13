import { createContext, useContext } from "react";

/**
 * 「打开某个 PR」的通道。
 *
 * 桌面端是 dock 的多实例面板，移动端是 NarratorPanel 自己的全屏抽屉 —— 两者都由
 * `NarratorPanel` 依据当前表面提供，深处的链接组件只认这个回调，不关心落在哪。
 *
 * 为 null 表示当前表面没有可承载的地方（脱离 dock 的画布面板），此时调用方应退回普通外链。
 */
export type PullOpener = (pullNumber: number) => void;

export const PullOpenerContext = createContext<PullOpener | null>(null);

export function usePullOpener(): PullOpener | null {
	return useContext(PullOpenerContext);
}
