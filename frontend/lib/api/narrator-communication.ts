import {
	COMMUNICATION_LIMITS,
	type CommunicationCandidates,
	type CommunicationMutation,
	type CommunicationMutationResult,
} from "@shared/narrator-communication";
import { request } from "./client";

export type CommunicationCandidatePurpose = "manual-connect";

export const narratorCommunicationApi = {
	searchCommunicationCandidates: (
		narratorId: string,
		query: string,
		options: {
			signal?: AbortSignal;
			limit?: number;
			targetId?: string;
			purpose?: CommunicationCandidatePurpose;
		} = {},
	) => {
		const params = new URLSearchParams({ q: query });
		if (options.limit !== undefined) params.set("limit", String(options.limit));
		if (options.targetId !== undefined) params.set("targetId", options.targetId);
		if (options.purpose !== undefined) params.set("purpose", options.purpose);
		return request<CommunicationCandidates>(
			`/narrators/${encodeURIComponent(narratorId)}/communication/candidates?${params}`,
			{ signal: options.signal, maxResponseBytes: COMMUNICATION_LIMITS.maxSnapshotBytes },
		);
	},
	mutateCommunication: (
		narratorId: string,
		mutation: CommunicationMutation,
		options: { signal?: AbortSignal } = {},
	) =>
		request<CommunicationMutationResult>(
			`/narrators/${encodeURIComponent(narratorId)}/communication`,
			{
				method: "POST",
				body: JSON.stringify(mutation),
				signal: options.signal,
				maxResponseBytes: 16 * 1024,
			},
		),
	/**
	 * 两个叙述者之间的往来时间线。
	 *
	 * 服务端只返回压在 `PAIR_PREVIEW_CHARS` 以内的预览与最小元数据，因此响应
	 * 上限按条数 × 单条预算给足即可，不需要按会话体量预留。
	 */
	readCommunicationTimeline: (
		narratorId: string,
		peerId: string,
		options: { signal?: AbortSignal; since?: string; limit?: number } = {},
	) => {
		const params = new URLSearchParams();
		if (options.since !== undefined) params.set("since", options.since);
		if (options.limit !== undefined) params.set("limit", String(options.limit));
		const query = params.toString();
		return request<CommunicationTimelinePage>(
			`/narrators/${encodeURIComponent(narratorId)}/communication/timeline/${encodeURIComponent(peerId)}${
				query ? `?${query}` : ""
			}`,
			{ signal: options.signal, maxResponseBytes: 512 * 1024 },
		);
	},
};

/** 合并时间线的一页。字段与 `server/services/conversation-pair.ts` 的投影一致。 */
export interface CommunicationTimelineMessage {
	id: string;
	fromNarratorId: string;
	toNarratorId: string;
	fromName: string | null;
	at: string;
	preview: string;
	fromFirst: boolean;
}

export interface CommunicationTimelinePage {
	messages: CommunicationTimelineMessage[];
	hasMore: boolean;
}
