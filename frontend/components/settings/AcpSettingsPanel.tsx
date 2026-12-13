/**
 * ACP 接入设置。
 *
 * 这个页面的目的很具体：让用户不必自己猜"编辑器该填什么"。
 * 令牌在哪、启动命令是什么、实例在非默认端口时怎么改，全部照抄即可。
 */

import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Card,
	Code,
	Group,
	Loader,
	Stack,
	Text,
	Title,
	Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconCheck, IconCopy, IconRefresh } from "@tabler/icons-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import { type AcpStatus, fetchAcpStatus, rotateAcpToken } from "../../lib/api/acp";
import { CopyButton } from "../common/CopyButton";
import { useConfirmDialog } from "../common/confirm-dialog-context";

/** 一行"标签 + 可复制值"，避免用户手动选中长令牌。 */
function CopyableRow({
	label,
	value,
	copyLabel,
	copiedLabel,
}: {
	label: string;
	value: string;
	copyLabel: string;
	copiedLabel: string;
}) {
	return (
		<Stack gap={4}>
			<Text size="sm" fw={500}>
				{label}
			</Text>
			<Group gap="xs" wrap="nowrap">
				<Code
					style={{ flex: 1, overflowX: "auto", whiteSpace: "nowrap", padding: "6px 10px" }}
					data-testid={`acp-value-${label}`}
				>
					{value}
				</Code>
				<CopyButton value={value} timeout={1500}>
					{({ copied, copy }) => (
						<Tooltip label={copied ? copiedLabel : copyLabel} withArrow>
							<ActionIcon variant="subtle" onClick={copy} aria-label={`${copyLabel} ${label}`}>
								{copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
							</ActionIcon>
						</Tooltip>
					)}
				</CopyButton>
			</Group>
		</Stack>
	);
}

export function AcpSettingsPanel() {
	const { t } = useTranslation("settings");
	const { data: user, isPending: userPending } = useCurrentUser();
	const isAdmin = user?.role === "admin";
	const confirm = useConfirmDialog();

	const [status, setStatus] = useState<AcpStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [rotating, setRotating] = useState(false);
	const request = useRef<AbortController | null>(null);

	const load = useCallback(async () => {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setLoading(true);
		try {
			setStatus(await fetchAcpStatus(controller.signal));
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") return;
			notifications.show({
				color: "red",
				message: error instanceof Error ? error.message : t("acp.loadFailed"),
			});
		} finally {
			setLoading(false);
		}
	}, [t]);

	useEffect(() => {
		if (!isAdmin) return;
		void load();
		return () => request.current?.abort();
	}, [isAdmin, load]);

	const rotate = async () => {
		const ok = await confirm({
			title: t("acp.rotateConfirmTitle"),
			message: t("acp.rotateConfirmMessage"),
			confirmLabel: t("acp.rotate"),
			confirmColor: "red",
		});
		if (!ok) return;
		setRotating(true);
		try {
			setStatus(await rotateAcpToken());
			notifications.show({ color: "green", message: t("acp.rotateDone") });
		} catch (error) {
			notifications.show({
				color: "red",
				message: error instanceof Error ? error.message : t("acp.rotateFailed"),
			});
		} finally {
			setRotating(false);
		}
	};

	if (userPending) {
		return (
			<Group justify="center" p="xl">
				<Loader size="sm" />
			</Group>
		);
	}

	if (!isAdmin) {
		return (
			<Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
				{t("acp.adminOnly")}
			</Alert>
		);
	}

	const copyLabels = { copyLabel: t("acp.copy"), copiedLabel: t("acp.copied") };

	return (
		<Stack gap="lg" maw={760}>
			<div>
				<Title order={2}>{t("acp.title")}</Title>
				<Text c="dimmed" size="sm" mt={4}>
					{t("acp.description")}
				</Text>
			</div>

			{loading && !status ? (
				<Group justify="center" p="xl">
					<Loader size="sm" />
				</Group>
			) : null}

			{status && !status.configured ? (
				<Alert color="yellow" icon={<IconAlertTriangle size={16} />} title={t("acp.notConfiguredTitle")}>
					{t("acp.notConfiguredBody")}
					<Code mt={6} block>
						{status.tokenPath}
					</Code>
				</Alert>
			) : null}

			{status ? (
				<>
					<Card withBorder padding="lg">
						<Group justify="space-between" mb="sm">
							<Group gap="xs">
								<Text fw={600}>{t("acp.tokenTitle")}</Text>
								<Badge color={status.configured ? "green" : "gray"} variant="light">
									{status.configured ? t("acp.tokenGenerated") : t("acp.tokenMissing")}
								</Badge>
							</Group>
							<Button
								variant="light"
								color="red"
								size="xs"
								leftSection={<IconRefresh size={14} />}
								loading={rotating}
								onClick={rotate}
							>
								{t("acp.rotate")}
							</Button>
						</Group>
						{status.token ? (
							<CopyableRow label={t("acp.tokenTitle")} value={status.token} {...copyLabels} />
						) : (
							<Text size="sm" c="dimmed">
								{t("acp.tokenNotYet")}
							</Text>
						)}
						<Text size="xs" c="dimmed" mt="sm">
							{t("acp.tokenWarning")}
						</Text>
					</Card>

					<Card withBorder padding="lg">
						<Text fw={600} mb="sm">
							{t("acp.editorConfig")}
						</Text>
						<Stack gap="md">
							<CopyableRow label={t("acp.command")} value={status.launch.command} {...copyLabels} />
							<CopyableRow
								label={t("acp.args")}
								value={status.launch.args.join(" ")}
								{...copyLabels}
							/>
							{/* 默认端口下用不到，写清楚条件才不会让人以为必填。 */}
							<Stack gap={4}>
								<Text size="sm" fw={500}>
									{t("acp.customPort")}
								</Text>
								<Text size="xs" c="dimmed">
									{t("acp.customPortHint", { url: status.baseUrl })}
								</Text>
								<Code block>{status.launch.argsWithUrl.join(" ")}</Code>
							</Stack>
							<CopyableRow label={t("acp.tokenPath")} value={status.tokenPath} {...copyLabels} />
						</Stack>
					</Card>

					<Alert color="blue" title={t("acp.howToTitle")}>
						<Stack gap={6}>
							<Text size="sm">{t("acp.howTo1")}</Text>
							<Text size="sm">{t("acp.howTo2")}</Text>
							<Text size="sm">{t("acp.howTo3")}</Text>
						</Stack>
					</Alert>
				</>
			) : null}
		</Stack>
	);
}