import {
	gitWorkspaceTarget,
	useGithubPulls,
	useGitWorkspace,
	useGitWorkspaceSubscription,
} from "@frontend/hooks/useGit";
import {
	Alert,
	Anchor,
	Badge,
	Box,
	Center,
	Collapse,
	Group,
	Loader,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	TextInput,
	UnstyledButton,
} from "@mantine/core";
import type { GithubPullSummary, GithubPullsFilter } from "@shared/github-pulls";
import {
	IconAlertTriangle,
	IconChevronDown,
	IconChevronRight,
	IconExternalLink,
	IconGitPullRequest,
	IconSearch,
} from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { usePullOpener } from "./pull-opener";

const FILTERS: GithubPullsFilter[] = ["open", "closed", "all"];

/**
 * PR 列表侧边栏（只读）。
 *
 * 三个区段：本会话相关（当前分支的 PR）、按筛选值列出的仓库 PR、以及空状态。搜索框在已取回
 * 的这一页里匹配编号、标题、作者与分支，切换筛选不必重新请求。
 *
 * 所有来自 GitHub 的文本（标题、作者、分支名）都按纯文本渲染，不进入 markdown 管线。
 */
export function GithubPullsPanel({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("git");
	const openPull = usePullOpener();
	const workspaceQuery = useGitWorkspace(narratorId);
	const workspace = workspaceQuery.data;
	const target = workspaceQuery.isError
		? null
		: gitWorkspaceTarget(narratorId, workspace ?? undefined);
	const [filter, setFilter] = useState<GithubPullsFilter>("open");
	const [query, setQuery] = useState("");
	const pullsQuery = useGithubPulls(target, { state: filter });
	const data = pullsQuery.data;
	// 工作区还没被确认时查询是 disabled 的，会一直停在 pending。
	// 必须显式处理这个状态，否则界面就是无限「正在读取」。
	const subscriptions = useGitWorkspaceSubscription(target);
	const suspended = !!target && !subscriptions.canRead(target);
	const needle = query.trim().toLowerCase();
	const matches = (pull: GithubPullSummary) =>
		needle === "" ||
		String(pull.number).includes(needle) ||
		pull.title.toLowerCase().includes(needle) ||
		(pull.author ?? "").toLowerCase().includes(needle) ||
		pull.headRefName.toLowerCase().includes(needle) ||
		pull.baseRefName.toLowerCase().includes(needle);

	if (workspaceQuery.isPending) return <PanelLoader label={t("pulls.loading")} />;

	// 没有可读的 Git 工作区：不是 Git 仓库、设备离线或尚未授权，都走这里。
	if (!target) {
		return (
			<PanelNotice
				title={t("pulls.title")}
				message={t("pulls.workspaceUnavailable")}
				onRetry={() => void workspaceQuery.refetch()}
				retrying={workspaceQuery.isFetching}
				retryLabel={t("pulls.retry")}
			/>
		);
	}

	const header = (
		<>
			<Group justify="space-between" px="sm" pt={6} pb={4} wrap="nowrap">				<Text size="xs" c="dimmed" truncate>
					{data?.repo ? `${data.repo.owner}/${data.repo.repo}` : ""}
					{data?.branch ? ` · ${data.branch}` : ""}
				</Text>
				<UnstyledButton onClick={() => void pullsQuery.refetch()} disabled={pullsQuery.isFetching}>
					<Text size="xs" c="dimmed">
						{pullsQuery.isFetching ? t("pulls.refreshing") : t("pulls.refresh")}
					</Text>
				</UnstyledButton>
			</Group>
			<Box px="sm" pb={6}>
				<SegmentedControl
					fullWidth
					size="xs"
					value={filter}
					onChange={(value) => setFilter(value as GithubPullsFilter)}
					data={FILTERS.map((value) => ({ value, label: t(`pulls.filter.${value}`) }))}
				/>
			</Box>
			<Box px="sm" pb={6}>
				<TextInput
					size="xs"
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					placeholder={t("pulls.searchPlaceholder")}
					leftSection={<IconSearch size={13} />}
					leftSectionWidth={28}
					rightSection={
						query ? (
							<UnstyledButton
								onClick={() => setQuery("")}
								aria-label={t("pulls.searchClear")}
								style={{ display: "flex" }}
							>
								<Text size="xs" c="dimmed">
									×
								</Text>
							</UnstyledButton>
						) : null
					}
				/>
			</Box>
		</>
	);

	if (suspended) {
		return (
			<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
				{header}
				<PanelNotice
					title={t("pulls.title")}
					message={t("pulls.workspacePending")}
					onRetry={() => subscriptions.refresh(target)}
					retrying={false}
					retryLabel={t("pulls.recheck")}
					tone="info"
				/>
			</Stack>
		);
	}

	if (pullsQuery.isPending) {
		return (
			<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
				{header}
				<PanelLoader label={t("pulls.loading")} />
			</Stack>
		);
	}

	if (pullsQuery.isError) {
		return (
			<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
				{header}
				<PanelNotice
					title={t("pulls.title")}
					message={t("pulls.readFailed")}
					onRetry={() => void pullsQuery.refetch()}
					retrying={pullsQuery.isFetching}
					retryLabel={t("pulls.retry")}
				/>
			</Stack>
		);
	}

	if (!data) return <PanelLoader label={t("pulls.loading")} />;

	if (data.reason) {
		return (
			<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
				{header}
				<PanelNotice
					title={t("pulls.title")}
					message={t(`pulls.reason.${data.reason}`)}
					onRetry={() => void pullsQuery.refetch({ cancelRefetch: true })}
					retrying={pullsQuery.isFetching}
					retryLabel={t("pulls.retry")}
					tone={data.reason === "gh_missing" || data.reason === "gh_logged_out" ? "info" : "warn"}
				/>
			</Stack>
		);
	}

	// 「本会话相关」永远按任意状态看当前分支；仓库区段跟随筛选值，并去掉已在会话区出现过的。
	const session = data.session.filter(matches);
	const repoPulls = data.open
		.filter((entry) => !data.session.some((seen) => seen.number === entry.number))
		.filter(matches);
	const nothingMatched = needle !== "" && session.length === 0 && repoPulls.length === 0;

	return (
		<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
			{header}
			<ScrollArea style={{ flex: 1, minHeight: 0 }}>
				{nothingMatched ? (
					<Text size="xs" c="dimmed" px="sm" py={8}>
						{t("pulls.searchEmpty", { query: query.trim() })}
					</Text>
				) : (
					<>
						<PullsSection
							title={t("pulls.sessionSection")}
							empty={t("pulls.sessionEmpty")}
							pulls={session}
							collapsedByDefault={false}
							onOpenDetail={openPull}
						/>
						<PullsSection
							title={t(`pulls.section.${filter}`)}
							empty={t(`pulls.empty.${filter}`)}
							pulls={repoPulls}
							collapsedByDefault={filter === "open" && needle === ""}
							onOpenDetail={openPull}
						/>
					</>
				)}
			</ScrollArea>
		</Stack>
	);
}

function PanelLoader({ label }: { label: string }) {
	return (
		<Center h="100%">
			<Stack align="center" gap={6}>
				<Loader size="sm" />
				<Text size="xs" c="dimmed">
					{label}
				</Text>
			</Stack>
		</Center>
	);
}

function PanelNotice({
	title,
	message,
	onRetry,
	retrying,
	retryLabel,
	tone = "warn",
}: {
	title: string;
	message: string;
	onRetry: () => void;
	retrying: boolean;
	retryLabel: string;
	tone?: "warn" | "info";
}) {
	return (
		<Stack gap={8} p="sm">
			<Alert
				color={tone === "info" ? "blue" : "yellow"}
				title={title}
				icon={<IconAlertTriangle size={16} />}
			>
				<Stack gap={6}>
					<Text size="xs">{message}</Text>
					<UnstyledButton onClick={onRetry} disabled={retrying}>
						<Text size="xs" c="blue">
							{retryLabel}
						</Text>
					</UnstyledButton>
				</Stack>
			</Alert>
		</Stack>
	);
}

function PullsSection({
	title,
	empty,
	pulls,
	collapsedByDefault,
	onOpenDetail,
}: {
	title: string;
	empty: string;
	pulls: GithubPullSummary[];
	collapsedByDefault: boolean;
	onOpenDetail: ((pullNumber: number) => void) | null;
}) {
	const [open, setOpen] = useState(!collapsedByDefault);
	const Chevron = open ? IconChevronDown : IconChevronRight;
	return (
		<Box>
			<UnstyledButton
				onClick={() => setOpen((value) => !value)}
				style={{ display: "block", width: "100%" }}
				px="sm"
				py={5}
			>
				<Group gap={4} wrap="nowrap">
					<Chevron size={13} color="var(--mantine-color-dimmed)" />
					<Text size="xs" fw={600}>
						{title}
					</Text>
					<Text size="xs" c="dimmed">
						{pulls.length}
					</Text>
				</Group>
			</UnstyledButton>
			<Collapse expanded={open}>
				{pulls.length === 0 ? (
					<Text size="xs" c="dimmed" px="sm" pb={6}>
						{empty}
					</Text>
				) : (
					<Stack gap={0}>
						{pulls.map((entry) => (
							<PullRow key={entry.number} pull={entry} onOpenDetail={onOpenDetail} />
						))}
					</Stack>
				)}
			</Collapse>
		</Box>
	);
}

/**
 * 一行 PR：整行打开详情页，右侧的箭头图标直接去 GitHub。
 *
 * 标题等文本一律按纯文本渲染。
 */
function PullRow({
	pull,
	onOpenDetail,
}: {
	pull: GithubPullSummary;
	onOpenDetail: ((pullNumber: number) => void) | null;
}) {
	const { t } = useTranslation("git");
	const branches =
		pull.headRefName && pull.baseRefName ? `${pull.headRefName} → ${pull.baseRefName}` : "";
	const title = (
		<Text size="xs" fw={500} truncate>
			{pull.title || `#${pull.number}`}
		</Text>
	);
	return (
		<Group gap={6} wrap="nowrap" align="flex-start" px="sm" py={5}>
			<Box c="dimmed" style={{ paddingTop: 2, display: "flex" }}>
				<IconGitPullRequest size={14} />
			</Box>
			<Stack gap={2} style={{ minWidth: 0, flex: 1 }}>
				{onOpenDetail ? (
					<UnstyledButton
						onClick={() => onOpenDetail(pull.number)}
						style={{ display: "block", width: "100%", textAlign: "left" }}
					>
						{title}
					</UnstyledButton>
				) : (
					// 没有详情宿主：标题直接去 GitHub。
					<Anchor
						href={pull.url}
						target="_blank"
						rel="noopener noreferrer"
						underline="never"
						c="inherit"
					>
						{title}
					</Anchor>
				)}
				<Group gap={6} wrap="nowrap">
					<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
						#{pull.number}
					</Text>
					{pull.author ? (
						<Text size="xs" c="dimmed" truncate>
							{pull.author}
						</Text>
					) : null}
					{branches ? (
						<Text size="xs" c="dimmed" truncate style={{ minWidth: 0 }}>
							{branches}
						</Text>
					) : null}
				</Group>
			</Stack>
			<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
				<PullBadges pull={pull} />
				<Anchor
					href={pull.url}
					target="_blank"
					rel="noopener noreferrer"
					underline="never"
					title={t("pulls.openOnGithub")}
					style={{ display: "flex", paddingTop: 2 }}
				>
					<IconExternalLink size={12} color="var(--mantine-color-dimmed)" />
				</Anchor>
			</Group>
		</Group>
	);
}

function PullBadges({ pull }: { pull: GithubPullSummary }) {
	const { t } = useTranslation("git");
	const checks = pull.checks;
	if (!checks && !pull.isDraft && pull.state === "OPEN") return null;
	return (
		<>
			{pull.isDraft ? (
				<Badge size="xs" variant="light" color="gray" radius="sm">
					{t("pulls.draft")}
				</Badge>
			) : null}
			{pull.state !== "OPEN" ? (
				<Badge
					size="xs"
					variant="light"
					radius="sm"
					color={pull.state === "MERGED" ? "violet" : "gray"}
				>
					{t(pull.state === "MERGED" ? "pulls.merged" : "pulls.closed")}
				</Badge>
			) : null}
			{checks ? (
				<Badge
					size="xs"
					variant="light"
					radius="sm"
					color={checks === "success" ? "teal" : checks === "failure" ? "red" : "yellow"}
				>
					{t(`pulls.checks.${checks}`)}
				</Badge>
			) : null}
		</>
	);
}
