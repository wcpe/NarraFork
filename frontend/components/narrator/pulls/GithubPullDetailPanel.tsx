import {
	gitWorkspaceTarget,
	useGithubPull,
	useGitWorkspace,
	useGitWorkspaceSubscription,
} from "@frontend/hooks/useGit";
import {
	Alert,
	Anchor,
	Badge,
	Box,
	Center,
	Divider,
	Group,
	Loader,
	ScrollArea,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import type { GithubPullDetail } from "@shared/github-pulls";
import { IconAlertTriangle, IconExternalLink, IconGitPullRequest } from "@tabler/icons-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

/**
 * 单个 PR 的详情（只读）。
 *
 * 标题、描述、作者、标签、分支名全部来自 GitHub，一律按纯文本渲染：不进 markdown 管线，
 * 不做 HTML 注入。
 */
export function GithubPullDetailPanel({
	narratorId,
	pullNumber,
}: {
	narratorId: string;
	pullNumber: number;
}) {
	const { t } = useTranslation("git");
	const workspaceQuery = useGitWorkspace(narratorId);
	const workspace = workspaceQuery.data;
	const target = useMemo(
		() => (!workspaceQuery.isError ? gitWorkspaceTarget(narratorId, workspace) : null),
		[narratorId, workspace, workspaceQuery.isError],
	);
	const pullQuery = useGithubPull(target, pullNumber);
	const data = pullQuery.data;
	const pull = data?.pull;
	// 与列表面板同一个坑：工作区未确认时查询是 disabled 的，会一直 pending。
	const subscriptions = useGitWorkspaceSubscription(target);
	const suspended = !!target && !subscriptions.canRead(target);

	if (workspaceQuery.isPending) return <PanelLoader label={t("pulls.loading")} />;

	if (suspended) {
		return (
			<PanelNotice
				message={t("pulls.workspacePending")}
				retryLabel={t("pulls.recheck")}
				onRetry={() => subscriptions.refresh(target)}
				retrying={false}
				tone="info"
			/>
		);
	}

	if (!target || pullQuery.isError) {
		return (
			<PanelNotice
				message={t("pulls.readFailed")}
				retryLabel={t("pulls.retry")}
				onRetry={() => void pullQuery.refetch()}
				retrying={pullQuery.isFetching}
			/>
		);
	}

	if (pullQuery.isPending) return <PanelLoader label={t("pulls.loading")} />;

	if (data?.reason || !pull) {
		const reason = data?.reason ?? "gh_unavailable";
		return (
			<PanelNotice
				message={t(`pulls.reason.${reason}`)}
				retryLabel={t("pulls.retry")}
				onRetry={() => void pullQuery.refetch({ cancelRefetch: true })}
				retrying={pullQuery.isFetching}
				tone={reason === "gh_missing" || reason === "gh_logged_out" ? "info" : "warn"}
			/>
		);
	}

	return (
		<Stack gap={0} style={{ height: "100%", minHeight: 0 }}>
			<Box px="sm" py={8}>
				<Stack gap={6}>
					<Group gap={6} wrap="nowrap" align="flex-start">
						<Box c="dimmed" style={{ paddingTop: 2 }}>
							<IconGitPullRequest size={15} />
						</Box>
						<Text size="sm" fw={600} style={{ flex: 1, minWidth: 0 }}>
							{pull.title || `#${pull.number}`}
						</Text>
						<StateBadges pull={pull} />
					</Group>
					<Group gap={6} wrap="nowrap">
						<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
							#{pull.number}
						</Text>
						{pull.author ? (
							<Text size="xs" c="dimmed" truncate>
								@{pull.author}
							</Text>
						) : null}
						<Text size="xs" c="dimmed" truncate style={{ minWidth: 0 }}>
							{`${pull.headRefName} → ${pull.baseRefName}`}
						</Text>
						<Anchor
							href={pull.url}
							target="_blank"
							rel="noopener noreferrer"
							underline="never"
							style={{ flexShrink: 0, display: "flex" }}
							title={t("pulls.openOnGithub")}
						>
							<IconExternalLink size={13} color="var(--mantine-color-dimmed)" />
						</Anchor>
					</Group>
					{pull.labels.length > 0 ? (
						<Group gap={4} wrap="wrap">
							{pull.labels.map((label) => (
								<Badge key={label} size="xs" variant="outline" color="gray" radius="sm">
									{label}
								</Badge>
							))}
						</Group>
					) : null}
				</Stack>
			</Box>
			<Divider />
			<ScrollArea style={{ flex: 1, minHeight: 0 }}>
				<Stack gap={8} px="sm" py={8}>
					<Text size="xs" c="dimmed">
						{t("pulls.stats", {
							additions: pull.additions,
							deletions: pull.deletions,
							files: pull.changedFiles,
						})}
					</Text>
					{pull.body ? (
						// 纯文本：保留换行，不解析 markdown，也不注入 HTML。
						<Text size="xs" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
							{pull.body}
						</Text>
					) : (
						<Text size="xs" c="dimmed">
							{t("pulls.noDescription")}
						</Text>
					)}
				</Stack>
			</ScrollArea>
		</Stack>
	);
}

function StateBadges({ pull }: { pull: GithubPullDetail }) {
	const { t } = useTranslation("git");
	return (
		<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
			{pull.isDraft ? (
				<Badge size="xs" variant="light" color="gray" radius="sm">
					{t("pulls.draft")}
				</Badge>
			) : null}
			<Badge
				size="xs"
				variant="light"
				radius="sm"
				color={pull.state === "OPEN" ? "teal" : pull.state === "MERGED" ? "violet" : "gray"}
			>
				{t(
					pull.state === "OPEN"
						? "pulls.open"
						: pull.state === "MERGED"
							? "pulls.merged"
							: "pulls.closed",
				)}
			</Badge>
			{pull.checks ? (
				<Badge
					size="xs"
					variant="light"
					radius="sm"
					color={
						pull.checks === "success" ? "teal" : pull.checks === "failure" ? "red" : "yellow"
					}
				>
					{t(`pulls.checks.${pull.checks}`)}
				</Badge>
			) : null}
		</Group>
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
	message,
	retryLabel,
	onRetry,
	retrying,
	tone = "warn",
}: {
	message: string;
	retryLabel: string;
	onRetry: () => void;
	retrying: boolean;
	tone?: "warn" | "info";
}) {
	return (
		<Stack gap={8} p="sm">
			<Alert
				color={tone === "info" ? "blue" : "yellow"}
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
