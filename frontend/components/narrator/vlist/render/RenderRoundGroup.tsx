"use client";

/**
 * RenderRoundGroup.tsx — 整轮折叠条。三态，两级展开。
 *
 * 两种形态共用这一套状态机，只有标题与高度上界不同：
 *   - `done`（默认）：一**已完成**的轮。"已处理 2m 14s · 12.3k token"，
 *     折的是「过程」，最终回复留在外面。
 *   - `live`：一**正在跑**的轮。"正在处理 17m 6s · 正在跑测试"，折的是全部
 *     过程元素，关进更高的限高窗口 —— 长轮不再把整屏推走，而读者仍能在窗口
 *     里看见最新的工具行。头部带一个呼吸点，「还在跑」在收起态也可见。
 *
 *   1. **收起**：一行头部。高度是常量（measure 层给出），零测量。
 *   2. **盒内预览**（点一下）：头部 + 被折元素原样渲染在下面。这一态的高度
 *      **不预测**，由 ResizeObserver 实测后经 `onUnknownHeight` 上报，shell 的
 *      `heightOverrides` 覆盖回几何。
 *   3. **提升为完整行**（预览里再点一次「展开为完整行」）：整轮回到内联，
 *      折叠条从序列里消失 —— 这一步由 shell 重建文档完成，本组件不参与。
 *
 * 为什么要两级：预览是「快速看一眼这轮做了什么」。子元素**保留自己的折叠能力**
 * （`ExactRow` 按子元素自己的 key 接 `onToggle`，所以工具卡能点开看 Command /
 * Output、Thoughts 能展开）；仍然缺的是右键菜单与块选中 —— 要那两样就该把它
 * 提升为正常行，让每个元素拿到完整身份。
 *
 * 本文件在 `render/` 下，不在零测量守卫扫描的纯路径里（见 CONTRACT.md §0）。
 */

import { IconChevronRight } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	ROUND_DONE_PREVIEW_MAX_HEIGHT,
	ROUND_LIVE_PREVIEW_MAX_HEIGHT,
	roundGroupHeaderHeight,
} from "../measure/measure-round-group";

/**
 * 展开态预览体的固定高度（px）—— 两种形态都由测量端定义，渲染端复用同一对
 * 常量，避免差几个像素导致「展开后又被拉一下」的重排。
 *
 * 选 ~13 行工具行：足够看出一轮用了哪些工具、卡在哪，又不至于把后续内容全推走。
 * 不跟随行距设置：这是「一屏能看多少」的取舍，而不是排版参数。
 */
export const ROUND_FOLD_PREVIEW_MAX_HEIGHT = ROUND_DONE_PREVIEW_MAX_HEIGHT;

/**
 * 进行中轮的固定窗口高度（px）。
 *
 * 与已完成轮的 260 是两回事，但**不是**「越大越好」：这个窗口是读者正盯着看的
 * 工作现场，给太高就会把输入框和后续内容一并挤出屏幕，反而失去「限高」的意义。
 * 240 ≈ 12 行工具行：够看清当前在跑什么、以及它上一步做了什么，又保证一屏里
 * 还留得住别的东西。
 *
 * 已从测量端导入（见文件顶部的 import），两边永远同源。
 */

export type RoundGroupRenderData = {
	/** 已拼好的标题（"已处理 2m 14s"）。 */
	title: string;
	/** 折叠里的元素个数（无障碍描述与调试用）。 */
	childCount: number;
	/** 这一轮的文件改动行数；缺失时整段不渲染（见 measure-round-group 的说明）。 */
	diffStats?: { added: number; removed: number };
	/** `live` = 正在跑的轮（限高窗口）；缺省/`done` = 已完成的轮。 */
	mode?: "done" | "live";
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
	const isLive = data.mode === "live";
	const previewMaxHeight = isLive
		? ROUND_LIVE_PREVIEW_MAX_HEIGHT
		: ROUND_FOLD_PREVIEW_MAX_HEIGHT;
	// live 限高窗口的滚动贴底：默认跟随最新工具行；读者向上翻看时暂停，
	// 重新回到贴底位置后恢复跟随。done 预览不用它 —— 那是静态回看，内容不会继续长。
	const previewScrollRef = useRef<HTMLDivElement | null>(null);
	const pinnedToBottomRef = useRef(true);
	/**
	 * 「下一次渲染不要贴底」的一次性标记。
	 *
	 * 框内点击几乎总是「展开/收起某张卡」：卡片随之改变高度，若这一帧继续贴底，
	 * 读者刚点开的那张卡会被自身的增高顶出视野上沿（他只是点了一下，内容却"跑掉了"）。
	 * 所以点击先把标记立起来，随后的那次渲染消费掉它，保持读者的阅读位置。
	 *
	 * 只抑制**一帧**：下一个流式片段到达时跟随照常恢复，读者不会被永久脱离最新内容。
	 */
	const suppressFollowOnceRef = useRef(false);
	// 每次重新展开 live 窗口都回到「跟随最新」的初始状态；否则读者上次上滚暂停后，
	// 收起再展开会看到窗口停在半中间，像漏掉了最新进展。
	useEffect(() => {
		if (open && isLive) pinnedToBottomRef.current = true;
	}, [open, isLive]);
	// 故意不带依赖数组：跟随贴底的时机是「新内容渲染完之后」，而 React 对 ReactNode
	// children 没有可靠的相等性可写进依赖（同一个父级每次渲染都造新节点，写进去等于
	// 每次都跑；不写又漏掉流式追加）。每次渲染后检查一次是幂等的 —— 只有贴底
	// 时才赋值 scrollTop，不跟随 / 收起 / done 轮都被前置条件挡掉，开销是一次
	// 属性读取。biome 的 useExhaustiveDependencies 不查无依赖数组的 effect。
	useEffect(() => {
		if (!open || !isLive || !pinnedToBottomRef.current) return;
		const el = previewScrollRef.current;
		if (!el) return;
		// 读者在框里点开一张卡时，卡片会瞬间长高。这一刻**不能**继续贴底：
		// 那会把他刚点开的卡片顶出视野上沿，看起来像「点了之后内容消失了」。
		// 框内展开本来就是这个窗口的正当用法（见文件头的两级展开说明），
		// 所以这里让位——只保持他当前的阅读位置，下一批流式内容到达时再恢复跟随。
		if (suppressFollowOnceRef.current) {
			suppressFollowOnceRef.current = false;
			return;
		}
		// 只在确实需要下移时赋值：无条件的 `scrollTop = scrollHeight` 即使高度没变
		// 也会派发 scroll 事件，而 onScroll 会更新 pinned 状态、触发重渲染，等于
		// 把「渲染 → 滚动 → 状态 → 渲染」接成一个自激循环。差值判断把它断开。
		const target = el.scrollHeight;
		if (Math.abs(el.scrollTop + el.clientHeight - target) < 1) return;
		el.scrollTop = target;
	});
	/**
	 * 框内发生了什么交互 —— 目前只用来判断「这一下会不会改变高度」。
	 *
	 * 用捕获阶段的委托而不是给每个子元素挂回调：子元素是外部渲染进来的任意卡片
	 * （工具卡、推理块、trace 行……），每种的可点击区域都不一样，逐个接线必然漏。
	 * 这里只做一件事：立一个一次性标记，让紧随其后的那次渲染不贴底。
	 *
	 * 为什么不检查点的是不是「展开按钮」：框内可点的东西几乎都会改高度（展开工具
	 * 详情、展开 trace 的早期行、切翻译），而漏判的代价（读者点开后卡片被顶走）
	 * 比多判的代价（这一帧不跟随，下一批流式内容到达即恢复）严重得多。
	 */
	const handlePreviewInteraction = () => {
		if (!isLive || !pinnedToBottomRef.current) return;
		suppressFollowOnceRef.current = true;
	};
	const handlePreviewScroll = () => {
		const el = previewScrollRef.current;
		if (!el) return;
		// 允许几 px 的取整误差：小数像素 / 缩放分辨率下 scrollHeight 与
		// scrollTop+clientHeight 很少正好相等，按 0 判定会让贴底跟随莫名失效。
		const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		pinnedToBottomRef.current = distanceToBottom <= 8;
	};
	/*
	 * 收起态高度必须**由测量端的常量直接给定**，不能交给浏览器排版结果。
	 *
	 * 这条是踩过坑才写下的：渲染层用 `inline-flex` + 文本行高，浏览器算出来的
	 * 高度取决于字体度量（12px 字号下文本行盒 15px、line-height 18.6px、flex
	 * 拉伸到 18px……），而测量端用的是 `12 × 1.68` 这类算术模型。两套模型给出的
	 * 数永远对不齐，而且差额**随读者的字号/行距设置变化** —— 虚拟列表按测量值
	 * 排版、实际按渲染值占位，累计误差就是滚动与重排时的轻微晃动。
	 *
	 * 修法：根 div 与按钮都显式 `height: headerHeight`。于是渲染高度**就是**测量
	 * 高度，两者在定义上相等，不存在需要对齐的算术差额。呼吸点是绝对定位，
	 * 两种 mode 走完全同一条高度路径。
	 */
	const headerHeight = roundGroupHeaderHeight();
	return (
		<div
			style={{
				paddingBottom: open ? 4 : 0,
				lineHeight: 0,
				display: "block",
				height: open ? undefined : headerHeight,
			}}
			data-round-group-mode={data.mode ?? "done"}
		>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				title={
					isLive
						? open
							? t("roundFoldLiveCollapse")
							: t("roundFoldLiveExpand")
						: open
							? t("roundFoldCollapse")
							: t("roundFoldExpand")
				}
				style={{
					display: "inline-flex",
					alignItems: "center",
					gap: 4,
					maxWidth: "100%",
					// 高度直接取自测量端常量：渲染值 == 测量值，虚拟列表与 DOM 不会分叉。
					height: headerHeight,
					boxSizing: "border-box",
					padding: `0 4px`,
					margin: "0 -4px",
					border: "none",
					background: "transparent",
					borderRadius: 4,
					cursor: "pointer",
					color: "var(--mantine-color-dimmed)",
					fontSize: "var(--mantine-font-size-xs)",
					lineHeight: 1.5,
					// 呼吸点是绝对定位的（见下），这里给它让出固定的左内边距。
					// 两种形态都留同样的左内边距 → 行高与行宽都不随 mode 变化。
					position: "relative",
					paddingLeft: 14,
				}}
			>
			{/* 进行中的轮：前置一个呼吸点，让「还在跑」这件事在收起态也一眼可见 ——
			    时间数字本身是静默的，静止的数字看起来像已经结束了。

			    ⚠️ 它**必须完全不占据行高**：`measureRoundGroup` 把收起态高度算成
			    一个与 mode 无关的常量（`roundGroupHeaderHeight()`），而这里若让
			    6px 的点参与行盒，live 行就会比 done 行高几像素 —— 块从 live 结算
			    成 done 时整行**向上跳一下**，读者看到的就是「收回去」的拉扯。

			    做法：绝对定位脱离行盒 + 给标题让出固定 10px 左内边距。这样两种
			    形态的行高完全一致，与测量端严格对齐。 */}
			{isLive ? (
				<span
					aria-hidden
					data-round-group-live-dot
					style={{
						position: "absolute",
						left: 4,
						top: "50%",
						transform: "translateY(-50%)",
						width: 6,
						height: 6,
						borderRadius: "50%",
						background: "var(--mantine-color-blue-5)",
						flexShrink: 0,
						pointerEvents: "none",
						animation: "pulse-dot 1.6s ease-in-out infinite",
					}}
				/>
			) : null}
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
						{/* 固定高度的滚动窗口（chunk 式）。
						   这里用 `height` 而不是 `maxHeight`：`maxHeight` 会让窗口随内容
						   从「不足」长到「封顶」，窗口尺寸本身在变，读者眼里就是「展开又在
						   缩放」。固定高度让窗口从第一帧起就是最终大小，内容只在框内滚动，
						   整页几何一次定死、不再重排 —— 这才是稳定的观感。
						   `overscrollBehavior: contain` 防止滚到底后继续带动整页。 */}
						<div
							ref={previewScrollRef}
							onScroll={handlePreviewScroll}
							onClickCapture={handlePreviewInteraction}
							style={{
								height: previewMaxHeight,
								flexShrink: 0,
								// 竖向恒留滚动条槽位（`scroll` + `stable` gutter）而不是 `auto`：
								// `auto` 会在内容刚好越过上限时**动态出现/消失**滚动条，宽度随之
								// 变化 15px，正文重新换行、行数变化、ResizeObserver 又上报新高度，
								// 形成「量→重排→再量」的循环 —— 表现为整块不停地收缩展开闪烁。
								// `scroll` 让槽位永远占着，宽度恒定，测量一次就稳定。
								overflowY: "scroll",
								scrollbarGutter: "stable",
								// 内容都是 markdown / 卡片，本来就按宽度换行；横向滚动条只会
								// 在亚像素取整时冒出来划一道，纯属噪音，直接禁掉。
								overflowX: "hidden",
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
