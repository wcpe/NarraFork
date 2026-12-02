/**
 * PeerConversationHost.tsx —— 会话面板内挂载互聊合流的宿主。
 *
 * 职责：找出本会话连接的 peer，拉取与它的往来时间线，构建
 * `PeerConversationModeContext` 的值并包在消息列表外面。列表侧的消费
 * （`PretextExactMessageList` 里的 `usePeerConversationMode`）早已就绪，
 * 这里补上的是「谁、什么时候、用哪条时间线」的决定。
 *
 * 决定的形状（第一版，刻意简单）：
 *
 *   - 子代理不合流：子会话的往来是它自己的事，合进来只会让主会话读者
 *     分不清哪句是谁说的（与列表侧 `!isSubagent` 的守卫一致）。
 *   - 恰好一个已连接 peer → 与它合流。
 *   - 多个 peer → 与**最近创建连接**的那个合流。多 peer 的切换 UI 留给
 *     后续；先让最常见的「我和一个 peer 在协作」场景看得到效果。
 *   - 没有连接 / 拓扑还没加载 → 不提供 context，列表与以前完全一致。
 *
 * 拉取节奏与通信拓扑面板里的时间线一致（5s 轮询 + 失焦停）：往来是
 * 双向的，对方发来的消息本会话这边没有自己的失效信号。
 */

import { useCommunicationTopology } from "@frontend/hooks/useCommunicationTopology";
import { narratorCommunicationApi } from "@frontend/lib/api/narrator-communication";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import {
	PeerConversationModeContext,
	type PeerConversationMode,
	type PeerConversationMessage,
} from "./peer-conversation-mode";

/** 与拓扑面板时间线一致的条数上限（服务端投影本身就带截断）。 */
const TIMELINE_LIMIT = 200;

/** 消息集的短哈希：revision 变了布局才重建，没变就复用旧 mode 对象。 */
function messagesRevision(messages: readonly PeerConversationMessage[]): string {
	let hash = 5381;
	for (const message of messages) {
		const text = `${message.id}|${message.at}|${message.preview.length};`;
		for (let index = 0; index < text.length; index++)
			hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
	}
	return `${messages.length}:${(hash >>> 0).toString(36)}`;
}

export function PeerConversationHost({
	narratorId,
	enabled,
	children,
}: {
	narratorId: string;
	/** 子代理等不应合流的场景传 false：不订阅拓扑、不拉时间线。 */
	enabled: boolean;
	children: ReactNode;
}) {
	const { topology } = useCommunicationTopology({ kind: "narrator", narratorId }, enabled);

	// 本会话参与的 peer 连接：取另一个端点。多个时选最近创建的那条——
	// 「正在协作」的通常就是最新连上的；这条规则至少是确定性的。
	const peerTarget = useMemo(() => {
		if (!enabled || !topology) return null;
		let best: { peerId: string; peerName: string; createdAt: string } | null = null;
		for (const peer of topology.peers) {
			const other =
				peer.endpointLo === narratorId
					? peer.endpointHi
					: peer.endpointHi === narratorId
						? peer.endpointLo
						: null;
			if (!other) continue;
			if (!best || peer.createdAt > best.createdAt) {
				const node = topology.nodes.find((entry) => entry.id === other);
				best = {
					peerId: other,
					peerName: node?.title?.trim() || node?.handle || other,
					createdAt: peer.createdAt,
				};
			}
		}
		return best;
	}, [enabled, topology, narratorId]);

	const timeline = useQuery({
		queryKey: ["narrator-communication-timeline", narratorId, peerTarget?.peerId],
		queryFn: ({ signal }) =>
			narratorCommunicationApi.readCommunicationTimeline(narratorId, peerTarget!.peerId, {
				signal,
				limit: TIMELINE_LIMIT,
			}),
		enabled: !!peerTarget,
		refetchInterval: 5000,
		staleTime: 2000,
	});

	const mode = useMemo<PeerConversationMode | null>(() => {
		if (!peerTarget || !timeline.data) return null;
		const messages = timeline.data.messages as readonly PeerConversationMessage[];
		if (messages.length === 0) return null;
		return {
			narratorId,
			peerId: peerTarget.peerId,
			peerName: peerTarget.peerName,
			messages,
			revision: messagesRevision(messages),
			hasMore: timeline.data.hasMore,
		};
	}, [peerTarget, timeline.data, narratorId]);

	if (!mode) return <>{children}</>;
	return <PeerConversationModeContext.Provider value={mode}>{children}</PeerConversationModeContext.Provider>;
}
