import { ActionIcon, Button, Group, Menu, Stack, Text, TextInput } from "@mantine/core";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import { IconCheck, IconDotsVertical } from "@tabler/icons-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelOptions } from "../../../hooks/useModelCatalog";
import type { ModelCatalogOption } from "../../../lib/api/model-catalog";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	type ModelOption,
} from "../../../lib/constants";
import { followDefaultLabel } from "../../../lib/follow-model-label";
import type { ModelMenuItems } from "./ModelMenuItems";
import { PaginatedSourceBrowser } from "./PaginatedSourceBrowser";

/** 排列方式记在 localStorage，与旧版菜单共用同一个键，切换后两个入口一致。 */
const MODEL_MENU_MODE_KEY = "narrafork_model_menu_mode";

export interface PaginatedModelMenuItemsProps
	extends Partial<ComponentProps<typeof ModelMenuItems>> {
	opened?: boolean;
	currentModel: string | null | undefined;
	onSelect: (value: string) => void;
	onShowPrice?: (model: ModelOption) => void;
	onSetAsDefaultModel?: (value: string) => void;
	onSetAsSummaryModel?: (value: string) => void;
	onEditDefaultModel?: () => void;
	onEditSummaryModel?: () => void;
	defaultModelValue?: string | null;
	summaryModelValue?: string | null;
	canFollowParent?: boolean;
	inheritance?: SubagentModelInheritance | null;
	label?: string;
}

/** The directory is read only while visible; every next/source page requires a gesture. */
export function PaginatedModelMenuItems({
	opened = true,
	currentModel,
	onSelect,
	onShowPrice,
	onSetAsDefaultModel,
	onSetAsSummaryModel,
	onEditDefaultModel,
	onEditSummaryModel,
	defaultModelValue,
	summaryModelValue,
	canFollowParent = false,
	label,
}: PaginatedModelMenuItemsProps) {
	const { t } = useTranslation("narrator");
	const { t: tc } = useTranslation("common");
	const [input, setInput] = useState("");
	const [q, setQ] = useState("");
	const [cursor, setCursor] = useState<string>();
	const [sourceModelId, setSourceModelId] = useState<string>();
	const [aggregationId, setAggregationId] = useState<string>();
	const [actions, setActions] = useState<string>();
	/**
	 * 双栏视图需要"每个 auto 模型 + 它的全部供应商"，而服务端分页一次只给一页。
	 * 因此双栏模式下先按 `auto` 范围把候选全部拉到本地（置顶的 auto 条目数量有限），
	 * 再交给 `ModelSourceBrowser` 做两栏联动。分页视图保持原有按需读取。
	 *
	 * 默认 `model`（双栏）：会话里最常问的就是"这个模型是哪个供应商的"，
	 * 单栏要么只给一个来源数、要么藏在下钻层里，都要多点一次。代价是首屏多一次
	 * auto 列表与来源查询，用户手动切到「供应商」后就不再发起。
	 */
	const [mode, setMode] = useState<"model" | "provider">(() => {
		try {
			// 只有明确存过 `provider` 才留在单栏，其余（含首次使用）都进双栏。
			return localStorage.getItem(MODEL_MENU_MODE_KEY) === "provider" ? "provider" : "model";
		} catch {
			return "model";
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem(MODEL_MENU_MODE_KEY, mode);
		} catch {
			/* storage unavailable */
		}
	}, [mode]);
	/** 双栏模式下聚焦的 auto 模型，右栏展示它的供应商。 */
	const [focused, setFocused] = useState<string>();
	const composing = useRef(false);
	const [composition, setComposition] = useState(false);
	useEffect(() => {
		if (!opened || composition || input === q) return;
		const timer = setTimeout(() => {
			setQ(input);
			setCursor(undefined);
		}, 180);
		return () => clearTimeout(timer);
	}, [input, q, opened, composition]);
	useEffect(() => {
		if (opened) return;
		setCursor(undefined);
		setSourceModelId(undefined);
		setAggregationId(undefined);
		setActions(undefined);
	}, [opened]);
	const pendingSearch = input !== q || composition;
	const query = useModelOptions(
		{
			q,
			cursor,
			sourceModelId,
			aggregationId,
			limit: 40,
			scope: sourceModelId || aggregationId ? "concrete" : "all",
		},
		opened && !pendingSearch,
	);
	/**
	 * 双栏模式的数据源：取 `scope: "auto"` 的全部条目（auto 条目本身不多），
	 * 搜索词变化时复用同一条查询，避免两套分页状态互相干扰。
	 */
	const twoColumn = mode === "model" && !sourceModelId && !aggregationId;
	const autoQuery = useModelOptions({ q, limit: 200, scope: "auto" }, opened && twoColumn);
	const autoItems = pendingSearch ? [] : (autoQuery.data?.items ?? []);
	/**
	 * 右栏：聚焦模型的全部具体来源（各供应商）。只有双栏模式下才查，
	 * 这样"哪个供应商"能在同一视图里直接看到，不必再点一次数字徽标。
	 */
	const sourcesQuery = useModelOptions(
		{ sourceModelId: focused, limit: 40, scope: "concrete" },
		opened && twoColumn && !!focused,
	);
	const rows = pendingSearch ? [] : (query.data?.items ?? []);
	const select = (value: string) => onSelect(value);
	const canShowDetails = (row: ModelCatalogOption) => {
		if (!onShowPrice) return false;
		if (!aggregationId) return row.provider !== "__agg__" && !row.aggregationId;
		// Nested references have no proven provider identity. Never guess a member's
		// routing destination for a card lookup or a protocol override write.
		const concrete = row.concreteValue;
		return (
			!!concrete &&
			concrete.includes(":") &&
			!concrete.startsWith("__") &&
			!concrete.startsWith("auto:")
		);
	};
	const details = (row: ModelCatalogOption) =>
		onShowPrice?.({ ...row, value: row.concreteValue ?? row.value });
	return (
		<Stack gap={4} miw={280} maw={mode === "model" ? 720 : 480}>
			{label && <Menu.Label>{label}</Menu.Label>}
			{/* 排列方式：模型（双栏）或按供应商分组。两栏共用一个视图设置，不占列标题。 */}
			{!sourceModelId && !aggregationId && (
				<Group justify="space-between" wrap="nowrap">
					<Text size="xs" c="dimmed">
						{t("modelMenuModeLabel")}
					</Text>
					<Button.Group>
						{(["model", "provider"] as const).map((value) => (
							<Button
								key={value}
								size="compact-xs"
								variant={mode === value ? "light" : "subtle"}
								data-model-menu-mode={value}
								title={
									value === "model" ? t("modelMenuModeModelHint") : t("modelMenuModeProviderHint")
								}
								onClick={() => setMode(value)}
							>
								{value === "model" ? t("modelMenuModeModel") : t("modelMenuModeProvider")}
							</Button>
						))}
					</Button.Group>
				</Group>
			)}
			<TextInput
				aria-label={t("modelFilterPlaceholder")}
				placeholder={t("modelFilterPlaceholder")}
				value={input}
				maxLength={100}
				onChange={(event) => setInput(event.currentTarget.value)}
				onCompositionStart={() => {
					composing.current = true;
					setComposition(true);
				}}
				onCompositionEnd={(event) => {
					composing.current = false;
					setInput(event.currentTarget.value);
					setComposition(false);
				}}
				onKeyDown={(event) => {
					if (composing.current || event.nativeEvent.isComposing) event.stopPropagation();
				}}
			/>
			{!sourceModelId && !aggregationId && !q && (
				<>
					<Menu.Item
						leftSection={
							currentModel === FOLLOW_DEFAULT_MODEL ? <IconCheck size={14} /> : undefined
						}
						onClick={() => select(FOLLOW_DEFAULT_MODEL)}
					>
						{followDefaultLabel(t, defaultModelValue)}
					</Menu.Item>
					{onEditDefaultModel && (
						<Menu.Item onClick={onEditDefaultModel}>{t("setAsDefaultModel")}</Menu.Item>
					)}
					<Menu.Item
						leftSection={
							currentModel === FOLLOW_SUMMARY_MODEL ? <IconCheck size={14} /> : undefined
						}
						onClick={() => select(FOLLOW_SUMMARY_MODEL)}
					>
						{summaryModelValue || t("modelGroupSummary")}
					</Menu.Item>
					{onEditSummaryModel && (
						<Menu.Item onClick={onEditSummaryModel}>{t("setAsSummaryModel")}</Menu.Item>
					)}
					{canFollowParent && (
						<Menu.Item onClick={() => select(FOLLOW_PARENT_MODEL)}>{t("followParent")}</Menu.Item>
					)}
					<Menu.Divider />
				</>
			)}
			{(sourceModelId || aggregationId) && (
				<Group gap="xs" wrap="nowrap">
					<Button
						size="xs"
						variant="subtle"
						onClick={() => {
							setSourceModelId(undefined);
							setAggregationId(undefined);
							setCursor(undefined);
							setActions(undefined);
						}}
					>
						{tc("back")}
					</Button>
					{/* 下钻层要说明"这一屏是什么"，否则只看到一串同名模型。 */}
					<Text size="xs" c="dimmed" truncate>
						{sourceModelId ? t("modelSourcesLayer") : t("modelAggregationLayer")}
					</Text>
				</Group>
			)}
			{/* 双栏：左列选模型，右列列出该模型在哪些供应商上可用，可逐个点选。 */}
			{twoColumn ? (
				<PaginatedSourceBrowser
					items={autoItems}
					currentModel={currentModel}
					focused={focused}
					onFocus={setFocused}
					onSelect={select}
					filter={q}
					loading={autoQuery.isFetching || pendingSearch}
					sources={sourcesQuery.data?.items ?? []}
					sourcesLoading={sourcesQuery.isFetching}
					sourcesHasMore={sourcesQuery.data?.hasMore ?? false}
					onLoadMoreSources={() => void sourcesQuery.refetch()}
				/>
			) : (
				rows.map((row) => (
					<Stack gap={0} key={row.value}>
						<Group gap={0} wrap="nowrap">
							<Menu.Item
								style={{ flex: 1, minWidth: 0 }}
								leftSection={currentModel === row.value ? <IconCheck size={14} /> : undefined}
								disabled={!!aggregationId && row.available === false}
								onClick={() => select(row.value)}
							>
								<Text size="sm" truncate>
									{row.label}
								</Text>
								{row.provider && (
									<Text size="xs" c="dimmed" truncate>
										{row.provider}
									</Text>
								)}
							</Menu.Item>
						{row.sourceCount != null && row.modelId && (
							<Button
								variant="subtle"
								size="compact-xs"
								// 只给数字看不出含义：点进去是该模型的各供应商，标题一并说明。
								title={t("modelSourcesCountHint", { count: row.sourceCount })}
								onClick={() => {
									setSourceModelId(row.modelId);
									setAggregationId(undefined);
									setActions(undefined);
									setCursor(undefined);
									setInput("");
									setQ("");
								}}
							>
								{t("modelSourcesCount", { count: row.sourceCount })}
							</Button>
						)}
						{row.memberCount != null && row.aggregationId && (
							<Button
								variant="subtle"
								size="compact-xs"
								onClick={() => {
									setAggregationId(row.aggregationId);
									setSourceModelId(undefined);
									setActions(undefined);
									setCursor(undefined);
									setInput("");
									setQ("");
								}}
							>
								{row.memberCount}
							</Button>
						)}
						{(canShowDetails(row) || onSetAsDefaultModel || onSetAsSummaryModel) && (
							<ActionIcon
								variant="subtle"
								aria-label={t("modelActions")}
								onClick={() => setActions(actions === row.value ? undefined : row.value)}
							>
								<IconDotsVertical size={14} />
							</ActionIcon>
						)}
					</Group>
					{actions === row.value && (
						<Group gap={4} pl="sm">
							{canShowDetails(row) && (
								<Button size="compact-xs" variant="subtle" onClick={() => details(row)}>
									{t("modelTooltip")}
								</Button>
							)}
							{onSetAsDefaultModel && (
								<Button
									size="compact-xs"
									variant="subtle"
									disabled={!!aggregationId && row.available === false}
									onClick={() => onSetAsDefaultModel(row.value)}
								>
									{t("setAsDefaultModel")}
								</Button>
							)}
							{onSetAsSummaryModel && (
								<Button
									size="compact-xs"
									variant="subtle"
									disabled={!!aggregationId && row.available === false}
									onClick={() => onSetAsSummaryModel(row.value)}
								>
									{t("setAsSummaryModel")}
								</Button>
							)}
						</Group>
					)}
				</Stack>
			))
			)}
			{(query.isFetching || pendingSearch) && (
				<Text size="xs" c="dimmed">
					{tc("loading")}
				</Text>
			)}
			{query.error && !pendingSearch && (
				<Stack gap={4}>
					<Text size="xs" c="red" role="alert">
						{query.error.message}
					</Text>
					<Button
						variant="subtle"
						size="xs"
						onClick={() => {
							if (cursor) setCursor(undefined);
							else void query.refetch();
						}}
					>
						{tc("retry")}
					</Button>
				</Stack>
			)}
			{!query.isFetching && !query.error && !pendingSearch && rows.length === 0 && (
				<Text size="xs" c="dimmed">
					{t("noModelMatches")}
				</Text>
			)}
			<Group justify="space-between">
				{cursor && (
					<Button variant="subtle" size="xs" onClick={() => setCursor(undefined)}>
						{tc("back")}
					</Button>
				)}
				{!pendingSearch && query.data?.hasMore && query.data.nextCursor && (
					<Button
						variant="subtle"
						size="xs"
						disabled={query.isFetching}
						onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
					>
						{t("contextComposition.loadMore")}
					</Button>
				)}
			</Group>
		</Stack>
	);
}
