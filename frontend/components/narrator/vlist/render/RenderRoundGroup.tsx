"use client";

/**
 * RenderRoundGroup.tsx — 整轮折叠条（"已处理 2m 14s"）。三态，两级展开。
 *
 *   1. **收起**：一行头部。高度是常量（measure 层给出），零测量。
 *   2. **盒内预览**（点一下）：头部 + 被折元素原样渲染在下面。这一态的高度
 *      **不预测**，由 ResizeObserver 实测后经 `onUnknownHeight` 上报，shell 的
 *      `heightOverrides` 覆盖回几何（见 `round-fold-heights` 的 retain 防线）。
 *   3. **提升为完整行**（预览里再点一次「展开为完整行」）：整轮回到内联，
 *      折叠条从序列里消失 —— 这一步由 shell 重建文档完成，本组件不参与。
 *
 * 为什么要两级：预览是「快速看一眼这轮做了什么」，内容仍在盒子里，因此没有
 * 右键菜单 / 块选中 / 独立虚拟化；真要继续操作这一轮的内容，就该把它提升为
 * 正常行，让每个元素都拿到完整身份。
 *
 * 本文件在 `render/` 下，不在零测量守卫扫描的纯路径里（见 CONTRACT.md §0）。
 */

import { IconChevronRight } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

/**
 * 展开态预览体的高度上界（px）。
 *
 * 选 ~13 行工具行：足够看出一轮用了哪些工具、卡在哪，又不至于把后续内容全推走。
 * 不跟随行距设置：这是「一屏能看多少」的取舍，而不是排版参数。
 */
const ROUND_FOLD_PREVIEW_MAX_HEIGHT = 260;

export type RoundGroupRenderData = {
	/** 已拼好的标题（"已处理 2m 14s"）。 */
	title: string;
	/** 折叠里的元素个数（无障碍描述与调试用）。 */
	childCount: number;
	/** 这一轮的文件改动行数；缺失时整段不渲染（见 measure-round-group 的说明）。 */
	diffStats?: { added: number; removed: number };
};

/**
 * `+12 −3`。
 *
 * 单独成段而不是拼进 `title`：`title` 是 ellipsis 单行文本，长度受可变时长 /
 * token 影响；把有方向的数据拼进去，一旦被截断就会只剩半截数字，比不显示更糟。
 * 这里让它在 title 之后、固定不收缩，宽度变化只挤压 title 本身。
 */
function DiffStats({ added, removed }: { added: number; removed: number }) {
	return (
		<span
			style={{
				display: "inline-flex",
				alignItems: "center",
				gap: 5,
				flexShrink: 0,
				fontFamily: "var(--mantine-font-family-monospace)",
				fontSize: "var(--mantine-font-size-xs)",
			}}
		>
			<span style={{ color: "var(--mantine-color-teal-5)" }}>+{added}</span>
			<span style={{ color: "var(--mantine-color-red-5)" }}>−{removed}</span>
		</span>
	);
}

export function RenderRoundGroup({
	data,
	open,
	onToggle,
	onPromote,
	children,
}: {
	data: RoundGroupRenderData;
	/** 盒内预览中。 */
	open: boolean;
	/** 收起 ↔ 预览。 */
	onToggle?: () => void;
	/** 预览 → 完整行（整轮回到内联）。 */
	onPromote?: () => void;
	/** 被折元素（由 shell 注入，每个仍是自己的 RenderXxx）。 */
	children?: ReactNode;
}) {
	const { t } = useTranslation("narrator");
	return (
		<div style={{ paddingBottom: open ? 4 : 0 }}>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				title={open ? t("roundFoldCollapse") : t("roundFoldExpand")}
				style={{
					display: "inline-flex",
					alignItems: "center",
					gap: 4,
					maxWidth: "100%",
					padding: "1px 4px",
					margin: "0 -4px",
					border: "none",
					background: "transparent",
					borderRadius: 4,
					cursor: "pointer",
					color: "var(--mantine-color-dimmed)",
					fontSize: "var(--mantine-font-size-xs)",
					lineHeight: 1.5,
				}}
			>
				<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
					{data.title}
				</span>
				{data.diffStats ? (
					<DiffStats added={data.diffStats.added} removed={data.diffStats.removed} />
				) : null}
				<IconChevronRight
					size={14}
					stroke={2}
					style={{
						flexShrink: 0,
						opacity: 0.7,
						transform: open ? "rotate(90deg)" : undefined,
						transition: "transform 250ms ease",
					}}
				/>
			</button>
			{open ? (
				<div>
					<div
						style={{
							marginTop: 6,
							paddingTop: 6,
							borderTop: "1px solid var(--mantine-color-dark-4)",
						}}
					>
						{/* 限高 + 内部滚动。
						   展开态的几何由实测回填（round-fold-heights），这里给一个上界，
						   让「一轮几十步」不会把整屏顶掉。限高在**外层容器**上生效，
						   实测读到的就是滚动容器的固定尺寸，因此与回填不冲突。
						   `overscrollBehavior: contain` 防止滚到底后继续带动整页。 */}
						<div
							style={{
								maxHeight: ROUND_FOLD_PREVIEW_MAX_HEIGHT,
								overflowY: "auto",
								overscrollBehavior: "contain",
								paddingRight: 4,
							}}
						>
							{children}
						</div>
					</div>
					{/* 第二级入口：内容需要完整交互（右键、选中、独立折叠）时用它。
					    文案保持极简 —— 它是一条说明，不是主操作。 */}
					<button
						type="button"
						onClick={onPromote}
						style={{
							marginTop: 4,
							padding: "1px 4px",
							margin: "4px 0 0 -4px",
							border: "none",
							background: "transparent",
							borderRadius: 4,
							cursor: "pointer",
							color: "var(--mantine-color-dimmed)",
							fontSize: "var(--mantine-font-size-xs)",
							opacity: 0.8,
						}}
					>
						{t("roundFoldPromote")} →
					</button>
				</div>
			) : null}
		</div>
	);
}
