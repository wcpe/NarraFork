import { Alert, Button, Group, NumberInput, Stack, Switch, Text, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useContainersCapability } from "../../hooks/usePlatform";
import { api } from "../../lib/api";
import { PodmanInstallModal } from "../container/PodmanInstallModal";

export interface WorkspaceContainersSectionProps {
	treeSnapshots: boolean;
	setTreeSnapshots: (v: boolean) => void;
	revertWorkspaceFiles: boolean;
	setRevertWorkspaceFiles: (v: boolean) => void;
	treeSnapshotsAutoGc: boolean;
	setTreeSnapshotsAutoGc: (v: boolean) => void;
	untrackedFileLimit: number;
	setUntrackedFileLimit: (v: number) => void;
	nativeWatcherEnabled: boolean;
	setNativeWatcherEnabled: (v: boolean) => void;
}

export function WorkspaceContainersSection(props: WorkspaceContainersSectionProps) {
	const { t } = useTranslation("settings");
	const containersCapability = useContainersCapability();
	const [podmanOpen, setPodmanOpen] = useState(false);
	const { data: podman } = useQuery({
		queryKey: ["podmanStatus"],
		queryFn: api.getPodmanStatus,
		enabled: containersCapability.supported,
	});

	return (
		<Stack>
			<Title order={5}>{t("workspaceSubSection")}</Title>
			<Switch
				label={t("treeSnapshotsEnabled")}
				description={t("treeSnapshotsEnabledDesc")}
				checked={props.treeSnapshots}
				onChange={(e) => props.setTreeSnapshots(e.currentTarget.checked)}
			/>
			<Switch
				label={t("revertWorkspaceFiles")}
				description={t("revertWorkspaceFilesDesc")}
				checked={props.revertWorkspaceFiles}
				onChange={(e) => props.setRevertWorkspaceFiles(e.currentTarget.checked)}
			/>
			<Switch
				label={t("treeSnapshotsAutoGc")}
				description={t("treeSnapshotsAutoGcDesc")}
				checked={props.treeSnapshotsAutoGc}
				onChange={(e) => props.setTreeSnapshotsAutoGc(e.currentTarget.checked)}
				disabled={!props.treeSnapshots}
			/>
			<NumberInput
				label={t("gitStatusUntrackedFileLimit")}
				description={t("gitStatusUntrackedFileLimitDesc")}
				value={props.untrackedFileLimit}
				onChange={(v) => props.setUntrackedFileLimit(typeof v === "number" ? v : 20000)}
				min={0}
				step={1000}
			/>
			<Switch
				label={t("watcherNativeEnabled")}
				description={t("watcherNativeEnabledDesc")}
				checked={props.nativeWatcherEnabled}
				onChange={(e) => props.setNativeWatcherEnabled(e.currentTarget.checked)}
			/>

			<Title order={5} mt="sm">
				{t("containersSubSection")}
			</Title>
			<Text size="sm" c="dimmed">
				{t("containersDesc")}
			</Text>
			{containersCapability.supported ? (
				<Group gap="sm">
					<Text size="sm">
						{podman?.installed
							? t("podmanInstalled", { version: podman.version ?? "" })
							: t("podmanNotInstalled")}
					</Text>
					<Button size="xs" variant="light" onClick={() => setPodmanOpen(true)}>
						{t("podmanManage")}
					</Button>
				</Group>
			) : (
				<Alert color="yellow" variant="light" title={t("containersUnsupportedTitle")}>
					{containersCapability.reason || t("containersUnsupported")}
				</Alert>
			)}
			<PodmanInstallModal opened={podmanOpen} onClose={() => setPodmanOpen(false)} />
		</Stack>
	);
}
