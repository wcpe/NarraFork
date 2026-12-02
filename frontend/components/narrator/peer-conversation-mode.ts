/**
 * peer-conversation-mode.ts —— 把「我与某个对等叙述者的往来」合进主会话时间轴。
 *
 * 解决的问题：一个叙述者收到 peer 的消息后，那条消息**已经是**它自己会话里的
 * 一个元素（`system_injection` → injection-bubble），但**我发出去、对方回过来的
 * 那一半**不在我的时间轴里 —— 它只存在于对方的会话。于是「我们俩聊了什么」
 * 被劈成两条各自不完整的时间线，只能靠打开通信拓扑面板、选中一对 peer 才看得到
 * 合并视图。
 *
 * 这个 context 就是那条缝：会话路由（或叙述者面板）在**读者明确要看某对往来**时
 * 提供它，列表就把对端的消息按时间插进自己的时间轴。缺省为 null —— 会话页默认
 * 什么都不提供，列表构建与以前完全一致（与 `team-conversation-mode` 同一范式）。
 *
 * 为什么是 opt-in 而不是默认开启：合流意味着**读另一个会话的消息**。这需要
 * 服务端两端都校验读权限（`GET /:id/communication/timeline/:peerId` 已经这么做），
 * 而把它做成默认会让每个会话都在后台拉它不认识的人的消息。默认关、明确开启，
 * 才不会把「能读」悄悄变成「在读」。
 *
 * 零依赖：会话路由可导入，不反向依赖 vlist。
 */

import { createContext, useContext } from "react";

/** 一条往来消息（服务端投影，与 `CommunicationTimelineMessage` 同构）。 */
export interface PeerConversationMessage {
	id: string;
	fromNarratorId: string;
	toNarratorId: string;
	/** 发送方显示名；缺失时用兜底名。 */
	fromName?: string | null;
	/** ISO 时间（`buffered_at`）：两个会话唯一可比的时标。 */
	at: string;
	/** 正文预览（服务端已截断）。 */
	preview: string;
	/** 发送方是本会话（决定气泡贴左还是贴右）。 */
	fromFirst: boolean;
}

export interface PeerConversationMode {
	/** 本会话的叙述者。任何别的列表（子代理的）都忽略这个 mode。 */
	narratorId: string;
	/** 对端叙述者。 */
	peerId: string;
	/** 对端显示名（气泡头兜底）。 */
	peerName: string;
	/** 往来消息，按 `(at, id)` 升序。 */
	messages: readonly PeerConversationMessage[];
	/**
	 * 变化即代表消息集变了 —— 参与布局重建与测量缓存的身份。
	 *
	 * 与 `TEAM_REVISION_MARK` 同理：不参与的话，跨页新增的往来消息会让已提交行
	 * 用旧的几何留在屏幕上。
	 */
	revision: string;
	/** 是否还有更早的往来消息没加载（决定时间线顶部是否提示被截断）。 */
	hasMore?: boolean;
}

export const PeerConversationModeContext = createContext<PeerConversationMode | null>(null);

export function usePeerConversationMode(): PeerConversationMode | null {
	return useContext(PeerConversationModeContext);
}

/**
 * 把「已加载的往来消息」裁到与当前消息窗口对应的那一段。
 *
 * 为什么要裁：主会话是按 `beforeSeq` 分页的，往来消息却是按时间上的。整段插进来
 * 会让读者在翻到很早的历史时突然看到一堆时间上属于「未来」的往来。用窗口两端的
 * 时间做裁剪，插进来的才总是「这段历史同时期发生的事」。
 *
 * @param messages 全部已加载往来（升序）
 * @param windowStartMs 当前窗口最早一条消息的时间；undefined = 不裁下界
 * @param windowEndMs   当前窗口最晚一条消息的时间；undefined = 不裁上界
 */
export function intersectPeerMessages(
	messages: readonly PeerConversationMessage[],
	windowStartMs: number | undefined,
	windowEndMs: number | undefined,
): PeerConversationMessage[] {
	if (windowStartMs === undefined && windowEndMs === undefined) return messages.slice();
	return messages.filter((message) => {
		const at = Date.parse(message.at);
		// 时间解析失败的条目保留：宁可多显示一条，也不要静默吞掉往来记录。
		if (Number.isNaN(at)) return true;
		if (windowStartMs !== undefined && at < windowStartMs) return false;
		if (windowEndMs !== undefined && at > windowEndMs) return false;
		return true;
	});
}
