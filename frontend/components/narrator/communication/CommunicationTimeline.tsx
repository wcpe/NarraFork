/**
 * CommunicationTimeline.tsx —— 两个叙述者之间的往来消息合并成一条时间线。
 *
 * 与 Team 模式的区别：Team 的 `team-event` 分隔线合并的是**工作项事件**
 * （work.review / work.merged 之类），单向进入协调者会话；这里合并的是两个会话
 * 之间真实的 `agent_message` 往来，双向交错。
 *
 * 只读：消息仍然各自归属自己的会话，这里只做投影展示。
 */

import { Box, Group, Stack, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
	type CommunicationTimelineMessage,
	narratorCommunicationApi,
} from "../../../lib/api/narrator-communication";

/** 时间线最多拉多少条（与服务端上限一致）。 */
const TIMELINE_LIMIT = 200;

function formatTime(iso: string, language: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
}

/** 一条消息。方向决定气泡贴哪一边：自己发出去的贴右、收到的贴左。 */
function TimelineRow({
	message,
	fallbackAuthor,
	language,
}: {
	message: CommunicationTimelineMessage;
	/** 发送方显示名缺失时的兜底（该方向的会话名）。 */
	fallbackAuthor: string;
	language: string;
}) {
	const outgoing = message.fromFirst;
	const author = message.fromName?.trim() || fallbackAuthor;
	return (
		<Group justify={outgoing ? "flex-end" : "flex-start"} wrap="nowrap" align="flex-start">
			<Box style={{ maxWidth: "78%", minWidth: 0 }}>
				<Group gap={6} mb={3} justify={outgoing ? "flex-end" : "flex-start"}>
					<Text size="xs" fw={600}>
						{author}
					</Text>
					<Text size="xs" c="dimmed">
						{formatTime(message.at, language)}
					</Text>
				</Group>
				<Box
					style={{
						padding: "7px 10px",
						borderRadius: 8,
						background: outgoing
							? "var(--mantine-color-default-hover)"
							: "var(--mantine-color-default)",
						border: "1px solid var(--mantine-color-default-border)",
					}}
				>
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{message.preview}
					</Text>
				</Box>
			</Box>
		</Group>
	);
}

export function CommunicationTimeline({
	narratorId,
	peerId,
	narratorName,
	peerName,
	language,
}: {
	narratorId: string;
	peerId: string;
	narratorName: string;
	peerName: string;
	language: string;
}) {
	const { t } = useTranslation("narrator");
	const { data, isLoading, isError } = useQuery({
		queryKey: ["narrator-communication-timeline", narratorId, peerId],
		queryFn: ({ signal }) =>
			narratorCommunicationApi.readCommunicationTimeline(narratorId, peerId, {
				signal,
				limit: TIMELINE_LIMIT,
			}),
		// 对话还在进行时值得跟随；同时避免窗口失焦时的无谓轮询。
		refetchInterval: 5000,
		staleTime: 2000,
	});

	if (isLoading) {
		return (
			<Text size="xs" c="dimmed">
				{t("communicationTimelineLoading")}
			</Text>
		);
	}
	if (isError) {
		return (
			<Text size="xs" c="dimmed">
				{t("communicationTimelineError")}
			</Text>
		);
	}
	const messages = data?.messages ?? [];
	if (messages.length === 0) {
		return (
			<Text size="xs" c="dimmed">
				{t("communicationTimelineEmpty", { first: narratorName, second: peerName })}
			</Text>
		);
	}
	return (
		<Stack gap="sm">
			{/* 服务端按时间升序返回；更早的没拉全时明确说出来，避免读者以为这就是全部。 */}
			{data?.hasMore ? (
				<Text size="xs" c="dimmed">
					{t("communicationTimelineTruncated")}
				</Text>
			) : null}
			{messages.map((message) => (
				<TimelineRow
					key={message.id}
					message={message}
					fallbackAuthor={message.fromFirst ? narratorName : peerName}
					language={language}
				/>
			))}
		</Stack>
	);
}
