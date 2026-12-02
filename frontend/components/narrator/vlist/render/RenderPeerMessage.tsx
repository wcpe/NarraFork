/**
 * RenderPeerMessage.tsx —— 主会话时间轴里的一条「对等往来」消息。
 *
 * 与 `injection-bubble` 刻意分开：那个渲染的是本文档自己的注入消息，框和抬头
 * 都按「系统投递」的语义设计；这里是**另一个会话**里对方说的话（或我说给对方
 * 的话），要读起来像一段对话 —— 所以在左、我说在右，并带一个方向性的头像位。
 *
 * 为什么要有头像位而不只是对齐：主会话时间轴里的行大多是「过程」（工具卡、
 * 推理），读者滑过时不会逐行读。头像是唯一能在余光里区分「这是别人插进来的一句」
 * 的标记，而对齐在不同宽度的容器里并不可靠。
 *
 * 尺寸契约：本元素进 `UNKNOWN_HEIGHT_FORWARDING_KINDS`，高度靠实测回填 ——
 * 正文是可变长的预格式化文本，换行数取决于容器宽度，无法纯算术预测。
 */

import type { MeasuredElement } from "@shared/pretext-layout/prepared-block";

/** 一条对等消息的数据（由 `peer-conversation-transform.ts` 合成）。 */
export type PeerMessageData = {
	messageId: string;
	fromNarratorId: string;
	toNarratorId: string;
	/** 发送方显示名（已兜底）。 */
	fromName: string;
	/** 发送方是本会话 → 气泡贴右。 */
	outgoing: boolean;
	/** 正文预览（服务端已截断到 400 字符）。 */
	preview: string;
	/** epoch ms；缺省则不显示时间。 */
	at?: number;
};

/** 头像位边长（px）。 */
const AVATAR_SIZE = 22;

function formatAt(at: number | undefined, language: string): string {
	if (typeof at !== "number" || !Number.isFinite(at)) return "";
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
}

/** 发件人的首字符，作为没有头像资源时的稳定占位。 */
function avatarInitial(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return "?";
	// 取第一个码点而不是第一个 UTF-16 单元：中文与 emoji 都不能被截半个。
	return Array.from(trimmed)[0] ?? "?";
}

export function RenderPeerMessage({
	measured,
	data,
	language,
}: {
	measured: MeasuredElement;
	data: PeerMessageData;
	/** 当前界面语言（时间格式用）。 */
	language: string;
}) {
	const outgoing = data.outgoing;
	const time = formatAt(data.at, language);
	return (
		<div
			data-vlist-peer-message-row
			data-peer-direction={outgoing ? "out" : "in"}
			style={{
				display: "flex",
				// 我发出去的贴右、收到的贴左 —— 与聊天软件一致，读者不用学。
				justifyContent: outgoing ? "flex-end" : "flex-start",
				alignItems: "flex-start",
				gap: 8,
				// 头像在右对齐时放到气泡右边，读起来才是「我说的」。
				flexDirection: outgoing ? "row-reverse" : "row",
			}}
		>
			<div
				aria-hidden
				data-vlist-peer-message-avatar
				style={{
					width: AVATAR_SIZE,
					height: AVATAR_SIZE,
					borderRadius: "50%",
					flexShrink: 0,
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					fontSize: 11,
					fontWeight: 600,
					background: outgoing
						? "var(--mantine-color-indigo-1)"
						: "var(--mantine-color-default-hover)",
					color: outgoing
						? "var(--mantine-color-indigo-9)"
						: "var(--mantine-color-dimmed)",
					userSelect: "none",
				}}
			>
				{avatarInitial(data.fromName)}
			</div>
			<div style={{ maxWidth: "78%", minWidth: 0 }}>
				<div
					data-vlist-peer-message-meta
					style={{
						display: "flex",
						alignItems: "baseline",
						gap: 6,
						marginBottom: 3,
						justifyContent: outgoing ? "flex-end" : "flex-start",
					}}
				>
					<span
						style={{
							fontSize: "var(--mantine-font-size-xs)",
							fontWeight: 600,
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{data.fromName}
					</span>
					{time ? (
						<span
							style={{
								fontSize: "var(--mantine-font-size-xs)",
								color: "var(--mantine-color-dimmed)",
								flexShrink: 0,
							}}
						>
							{time}
						</span>
					) : null}
				</div>
				<div
					data-vlist-peer-message-body
					style={{
						padding: "7px 10px",
						borderRadius: 8,
						// 我发的用浅主色、收到的用中性底：方向靠颜色也能读出来，
						// 不依赖对齐（窄屏下对齐会被挤到看不出差别）。
						background: outgoing
							? "light-dark(var(--mantine-color-indigo-0), color-mix(in srgb, var(--mantine-color-indigo-8) 30%, var(--mantine-color-dark-6)))"
							: "var(--mantine-color-default)",
						border: "1px solid var(--mantine-color-default-border)",
						fontSize: "var(--mantine-font-size-sm)",
						whiteSpace: "pre-wrap",
						overflowWrap: "anywhere",
					}}
				>
					{data.preview}
				</div>
			</div>
		</div>
	);
}
