/**
 * The context window's detail list: which messages and tools occupy the window.
 *
 * Rendered as a dock resource panel (sibling of the chat panel). Rows come from the
 * same classification the status-bar bar draws from, so the numbers agree by
 * construction; clicking a row asks the chat panel to scroll to and highlight that
 * message via the dock context's `scrollToMessage` bridge.
 *
 * Honesty about three different sources is a feature here, not an implementation
 * detail: a row with no message id is NOT clickable, and a category whose detail needs
 * a live session says so rather than rendering an empty list that looks like "zero".
 */

import { getNarratorContextDetail } from "@frontend/lib/api/context-composition";
import { formatCompactNumber } from "@frontend/lib/compact-number";
import {
	ActionIcon,
	Alert,
	Box,
	Group,
	Loader,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import {
	CONTEXT_CATEGORIES,
	type ContextCategory,
	type ContextDetailPage,
	type ContextDetailRow,
	contextCharacterPercent,
} from "@shared/context-composition";
import { IconAlertCircle, IconArrowRight, IconRefresh } from "@tabler/icons-react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNarratorDockContext } from "../dock/NarratorDockContext";

/** Mirrors the palette the status-bar bar uses, so a color means one thing. */
const CATEGORY_COLORS: Record<ContextCategory, string> = {
	system: "indigo",
	summary: "grape",
	toolDefinition: "violet",
	user: "blue",
	assistant: "teal",
	reasoning: "cyan",
	toolCall: "orange",
	toolResult: "yellow",
	attachment: "pink",
	other: "gray",
};

/** Categories that need a live session for their detail; there is nothing to page. */
const _RUNTIME_CATEGORIES: ReadonlySet<ContextCategory> = new Set(["system", "toolDefinition"]);

export function ContextCompositionDetailPanel({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	const [category, setCategory] = useState<ContextCategory>("user");

	const query = useInfiniteQuery({
		queryKey: ["contextDetail", narratorId, category],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ signal, pageParam }) =>
			getNarratorContextDetail(narratorId, category, signal, pageParam),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 0,
		retry: false,
	});

	const pages = query.data?.pages;
	const first = pages?.[0];
	const rows = useMemo(() => (pages ? pages.flatMap((page) => page.rows) : []), [pages]);
	const totalChars = first?.rows.reduce((sum, row) => sum + row.chars, 0) ?? 0;

	const scrollToMessage = dock?.scrollToMessage;
	// Missing bridge = no jump control at all (disabled, not silently inert). See the
	// `registerScrollToMessage` contract in NarratorDockContext.
	const canJump = !!scrollToMessage;
	const handleJump = useCallback(
		(messageId: string) => {
			scrollToMessage?.(messageId);
		},
		[scrollToMessage],
	);

	return (
		<Stack gap="xs" h="100%" style={{ minHeight: 0 }}>
			<Group justify="space-between" gap="xs" wrap="nowrap">
				<Text size="sm" fw={600}>
					{t("contextComposition.detail.title")}
				</Text>
				<Group gap={4} wrap="nowrap">
					{query.isFetching && (
						<Loader size="xs" aria-label={t("contextComposition.detail.loading")} />
					)}
					<ActionIcon
						size="sm"
						variant="subtle"
						data-testid="context-detail-refresh"
						aria-label={t("contextComposition.detail.refresh")}
						disabled={query.isFetching}
						onClick={() => void query.refetch()}
					>
						<IconRefresh size={14} />
					</ActionIcon>
				</Group>
			</Group>

			<SegmentedControl
				size="xs"
				value={category}
				onChange={(value) => setCategory(value as ContextCategory)}
				data={CONTEXT_CATEGORIES.map((item) => ({
					value: item,
					label: t(`contextComposition.categories.${item}`),
				}))}
				// Nine categories do not fit a narrow panel; wrapping keeps every one
				// reachable instead of hiding the tail behind a scroll.
				style={{ flexWrap: "wrap" }}
			/>

			{first && <SourceNotice page={first} totalChars={totalChars} />}

			{query.isError && (
				<Group gap="xs">
					<Text size="sm" c="red">
						{t("contextComposition.detail.error")}
					</Text>
					<ActionIcon
						size="sm"
						variant="subtle"
						aria-label={t("contextComposition.detail.retry")}
						onClick={() => void query.refetch()}
					>
						<IconRefresh size={14} />
					</ActionIcon>
				</Group>
			)}

			<ScrollArea style={{ flex: 1, minHeight: 0 }} type="auto">
				<Stack gap={4} pb="xs">
					{rows.map((row) => (
						<DetailRow
							key={row.key}
							row={row}
							totalChars={totalChars}
							canJump={canJump}
							onJump={handleJump}
						/>
					))}
					{pages?.at(-1)?.nextCursor && (
						<UnstyledButton
							data-testid="context-detail-more"
							onClick={() => void query.fetchNextPage()}
							style={{ padding: "4px 8px" }}
						>
							<Text size="xs" c="dimmed">
								{t("contextComposition.detail.loadMore")}
							</Text>
						</UnstyledButton>
					)}
				</Stack>
			</ScrollArea>
		</Stack>
	);
}

/**
 * Why the list looks the way it does.
 *
 * Three genuinely different situations must not share one appearance: real per-message
 * rows, rows that carry no identity, and a category that needs a live session. Collapsing
 * them would let the panel read as "this category is empty" when it is not.
 */
function SourceNotice({ page, totalChars }: { page: ContextDetailPage; totalChars: number }) {
	const { t } = useTranslation("narrator");
	if (page.source === "unavailable") {
		return (
			<Alert
				variant="light"
				color="gray"
				p="xs"
				data-testid="context-detail-unavailable"
				icon={<IconAlertCircle size={14} />}
			>
				<Text size="xs">{t("contextComposition.detail.needsLiveSession")}</Text>
			</Alert>
		);
	}
	if (page.source === "runtime") {
		return (
			<Text size="xs" c="dimmed" data-testid="context-detail-runtime-notice">
				{t("contextComposition.detail.runtimeNotice")}
			</Text>
		);
	}
	if (page.source === "request") {
		return (
			<Text size="xs" c="dimmed" data-testid="context-detail-request-notice">
				{t("contextComposition.detail.requestNotice")}
			</Text>
		);
	}
	if (!page.rows.length) {
		return (
			<Text size="xs" c="dimmed" data-testid="context-detail-empty">
				{t("contextComposition.detail.empty")}
			</Text>
		);
	}
	return (
		<Text size="xs" c="dimmed" data-testid="context-detail-summary">
			{t("contextComposition.detail.rowCount", {
				count: page.rows.length,
				chars: formatCompactNumber(totalChars).compact,
			})}
		</Text>
	);
}

function DetailRow({
	row,
	totalChars,
	canJump,
	onJump,
}: {
	row: ContextDetailRow;
	totalChars: number;
	canJump: boolean;
	onJump: (messageId: string) => void;
}) {
	const { t } = useTranslation("narrator");
	const percent = contextCharacterPercent(row.chars, totalChars);
	const label = row.toolName ?? t(`contextComposition.categories.${row.category}`);
	const preview = row.preview?.trim();

	// A row with no message id has nothing to scroll to. Rendering it as a disabled
	// button (rather than a plain row) keeps the affordance honest: the reader can see
	// it is normally clickable and why this one is not.
	const content = (
		<Group gap="xs" wrap="nowrap" align="flex-start">
			<Box
				w={8}
				h={8}
				mt={6}
				style={{
					borderRadius: 2,
					flexShrink: 0,
					background: `var(--mantine-color-${CATEGORY_COLORS[row.category]}-6)`,
				}}
			/>
			<Stack gap={2} style={{ flex: 1, minWidth: 0 }}>
				<Group gap={6} wrap="nowrap">
					<Text size="xs" fw={600} style={{ flexShrink: 0 }}>
						{label}
					</Text>
					<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
						{t("contextComposition.detail.rowChars", {
							chars: formatCompactNumber(row.chars).compact,
							percent: percent.toFixed(1),
						})}
					</Text>
				</Group>
				{preview && (
					<Text size="xs" c="dimmed" lineClamp={2} style={{ wordBreak: "break-word" }}>
						{preview}
						{row.previewTruncated ? "…" : ""}
					</Text>
				)}
			</Stack>
			{row.messageId && canJump && (
				<IconArrowRight size={14} color="var(--mantine-color-dimmed)" style={{ flexShrink: 0 }} />
			)}
		</Group>
	);

	if (!row.messageId) {
		return (
			<Box px="xs" py={4} data-testid="context-detail-row-static">
				{content}
			</Box>
		);
	}
	if (!canJump) {
		return (
			<Tooltip label={t("contextComposition.detail.jumpUnavailable")} withArrow>
				<Box px="xs" py={4} data-testid="context-detail-row-no-bridge">
					{content}
				</Box>
			</Tooltip>
		);
	}
	return (
		<UnstyledButton
			px="xs"
			py={4}
			data-testid="context-detail-row"
			aria-label={t("contextComposition.detail.jumpToMessage")}
			onClick={() => onJump(row.messageId as string)}
			style={{ display: "block", width: "100%", borderRadius: 4 }}
		>
			{content}
		</UnstyledButton>
	);
}
