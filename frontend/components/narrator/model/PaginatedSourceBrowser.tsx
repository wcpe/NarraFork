/**
 * 分页版模型菜单的双栏浏览器。
 *
 * 与 `ModelSourceBrowser` 的差别：那边依赖一次性拿到的 `autoSources`，
 * 这里的数据是服务端分页的 `ModelCatalogOption`（每行只有 `sourceCount`）。
 * 因此右栏不是"同一模型的多个来源对象"，而是**按需查询该模型的供应商页**
 * （`scope: "concrete"` + `sourceModelId`）。
 *
 * 这样既保住了"左选模型、右看供应商"的双栏体验，又不必把整个目录一次性拉进来。
 */

import { Box, Button, Group, Loader, Menu, Stack, Text } from "@mantine/core";
import { IconCheck } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModelCatalogOption } from "../../../lib/api/model-catalog";

export interface PaginatedSourceBrowserProps {
	/** 左列的 auto 模型行。 */
	items: ModelCatalogOption[];
	currentModel: string | null | undefined;
	focused: string | undefined;
	onFocus: (modelId: string | undefined) => void;
	onSelect: (value: string) => void;
	filter: string;
	loading: boolean;
	/**
	 * 右栏数据。由调用方注入而不是组件内部取：双栏要在菜单里同步渲染，
	 * 把请求也放进来会让组件既管展示又管取数，测试与复用都更难。
	 */
	sources: ModelCatalogOption[];
	sourcesLoading?: boolean;
	sourcesHasMore?: boolean;
	onLoadMoreSources?: () => void;
}

/** 两栏共用一次滚动高度，避免一栏长一栏短时错位。 */
const COLUMN_MAX_HEIGHT = "45vh";

export function PaginatedSourceBrowser({
	items,
	currentModel,
	focused,
	onFocus,
	onSelect,
	filter,
	loading,
	sources,
	sourcesLoading = false,
	sourcesHasMore = false,
	onLoadMoreSources,
}: PaginatedSourceBrowserProps) {
	const { t } = useTranslation("narrator");
	const { t: tc } = useTranslation("common");

	// 首次进入时把焦点放在当前模型的模型行上；没有就取第一个。
	const [autoFocusDone, setAutoFocusDone] = useState(false);
	useEffect(() => {
		if (autoFocusDone || items.length === 0) return;
		const match = items.find((item) => item.value === currentModel);
		onFocus(match?.modelId ?? items[0].modelId);
		setAutoFocusDone(true);
	}, [items, currentModel, onFocus, autoFocusDone]);
	// 菜单关闭后重开要重新定位（沿用旧的记忆会让右栏停在过期模型上）。
	useEffect(() => {
		if (!filter) return;
		setAutoFocusDone(false);
	}, [filter]);

	const focusedRow = items.find((item) => item.modelId === focused);

	return (
		<Group align="flex-start" gap="xs" wrap="nowrap" miw={0}>
			{/* 左列：模型 */}
			<Box style={{ flex: 1, minWidth: 0, maxHeight: COLUMN_MAX_HEIGHT, overflowY: "auto" }}>
				<Stack gap={0}>
					{loading && items.length === 0 && (
						<Text size="xs" c="dimmed" px={4}>
							{tc("loading")}
						</Text>
					)}
					{!loading && items.length === 0 && (
						<Text size="xs" c="dimmed" px={4}>
							{t("noModelMatches")}
						</Text>
					)}
					{items.map((item) => {
						const isFocused = item.modelId === focused;
						const isCurrent = item.value === currentModel;
						return (
							<Menu.Item
								key={item.value}
								// 悬停与键盘都能切换右栏，点一下则直接选中这个 auto 模型。
								onMouseEnter={() => onFocus(item.modelId)}
								onFocus={() => onFocus(item.modelId)}
								onClick={() => {
									onFocus(item.modelId);
									onSelect(item.value);
								}}
								leftSection={isCurrent ? <IconCheck size={14} /> : undefined}
								style={{
									background: isFocused ? "var(--mantine-color-default-hover)" : undefined,
								}}
							>
								<Text size="sm" truncate>
									{item.label}
								</Text>
								{item.provider && (
									<Text size="xs" c="dimmed" truncate>
										{item.provider}
									</Text>
								)}
							</Menu.Item>
						);
					})}
				</Stack>
			</Box>

			{/* 右列：该模型的供应商来源。这一栏回答"到底是哪个供应商"。 */}
			<Box
				style={{
					flex: 1,
					minWidth: 0,
					maxHeight: COLUMN_MAX_HEIGHT,
					overflowY: "auto",
					borderLeft: "1px solid var(--mantine-color-default-border)",
				}}
			>
				<Stack gap={0}>
					<Text size="xs" c="dimmed" px={4} py={2}>
						{focusedRow ? t("modelSourcesOf", { model: focusedRow.label }) : t("modelSourcesHint")}
					</Text>
					{sourcesLoading && sources.length === 0 && (
						<Group px={4} py={2} gap={6}>
							<Loader size={12} />
							<Text size="xs" c="dimmed">
								{tc("loading")}
							</Text>
						</Group>
					)}
					{!sourcesLoading && sources.length === 0 && focused && (
						<Text size="xs" c="dimmed" px={4} py={2}>
							{t("modelSourcesEmpty")}
						</Text>
					)}
					{sources.map((source) => (
						<Menu.Item
							key={source.value}
							leftSection={source.value === currentModel ? <IconCheck size={14} /> : undefined}
							disabled={source.available === false}
							onClick={() => onSelect(source.value)}
						>
							<Text size="sm" truncate>
								{source.label}
							</Text>
							{/* 供应商名单独一行、保留原始拼写，方便直接对上是哪个服务。 */}
							{source.provider && (
								<Text size="xs" c="dimmed" truncate>
									{source.provider}
								</Text>
							)}
						</Menu.Item>
					))}
					{sourcesHasMore && (
						<Button variant="subtle" size="compact-xs" onClick={() => onLoadMoreSources?.()}>
							{t("contextComposition.loadMore")}
						</Button>
					)}
				</Stack>
			</Box>
		</Group>
	);
}
