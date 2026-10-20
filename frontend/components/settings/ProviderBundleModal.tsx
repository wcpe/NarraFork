/**
 * Export or import the instance's provider configuration.
 *
 * The one decision here is whether the file carries live API keys. It is asked
 * explicitly rather than defaulted, because both answers are legitimate: a redacted
 * bundle documents an instance's topology safely, a full one is what actually
 * migrates it. The dialog repeats which one the user is about to produce.
 */
import { Alert, Button, FileButton, Group, Modal, Radio, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconDownload, IconUpload } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { describeApiError } from "../../lib/api-error";

function saveBlob(blob: Blob, fileName: string) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	document.body.appendChild(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}

export function ProviderBundleModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
	const { t } = useTranslation("settings");
	const { t: te } = useTranslation("errors");
	const qc = useQueryClient();
	const [includeSecrets, setIncludeSecrets] = useState(false);

	const exportMutation = useMutation({
		mutationFn: async () => api.downloadProviderBundle(includeSecrets),
		onSuccess: (result) => {
			saveBlob(result.blob, result.fileName);
			notifications.show({
				title: t("providersBundleExportDoneTitle"),
				message: includeSecrets
					? t("providersBundleExportDoneWithSecrets")
					: t("providersBundleExportDoneRedacted"),
				color: includeSecrets ? "yellow" : "green",
			});
			onClose();
		},
		onError: (error) => {
			notifications.show({
				title: t("providersBundleErrorTitle"),
				message: describeApiError(error, te, t("providersBundleExportError")).message,
				color: "red",
			});
		},
	});

	const importMutation = useMutation({
		mutationFn: async (file: File) => {
			const parsed = JSON.parse(await file.text());
			return api.importProviderBundle(parsed);
		},
		onSuccess: (result) => {
			void qc.invalidateQueries({ queryKey: ["settings"] });
			notifications.show({
				title: t("providersBundleImportDoneTitle"),
				message: t("providersBundleImportDone", {
					added: result.added,
					updated: result.updated,
					skipped: result.skipped,
				}),
				color: "green",
			});
			onClose();
		},
		onError: (error) => {
			notifications.show({
				title: t("providersBundleErrorTitle"),
				message: describeApiError(error, te, t("providersBundleImportError")).message,
				color: "red",
			});
		},
	});

	return (
		<Modal
			opened={opened}
			onClose={() => {
				if (exportMutation.isPending || importMutation.isPending) return;
				onClose();
			}}
			title={t("providersBundleTitle")}
			size="lg"
		>
			<Stack gap="md">
				<Text size="xs" c="dimmed">
					{t("providersBundleDescription")}
				</Text>

				<Radio.Group
					value={includeSecrets ? "secrets" : "redacted"}
					onChange={(value) => setIncludeSecrets(value === "secrets")}
				>
					<Stack gap={6}>
						<Radio value="redacted" label={t("providersBundleRedacted")} />
						<Radio value="secrets" label={t("providersBundleWithSecrets")} />
					</Stack>
				</Radio.Group>

				{includeSecrets ? (
					<Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
						{t("providersBundleSecretsWarning")}
					</Alert>
				) : null}

				<Group justify="space-between">
					<FileButton
						onChange={(file) => {
							if (file) importMutation.mutate(file);
						}}
						accept="application/json,.json"
					>
						{(props) => (
							<Button
								{...props}
								variant="default"
								leftSection={<IconUpload size={16} />}
								loading={importMutation.isPending}
							>
								{t("providersBundleImportAction")}
							</Button>
						)}
					</FileButton>
					<Group gap="xs">
						<Button variant="default" onClick={onClose}>
							{t("providersBundleCancel")}
						</Button>
						<Button
							leftSection={<IconDownload size={16} />}
							onClick={() => exportMutation.mutate()}
							loading={exportMutation.isPending}
						>
							{t("providersBundleExportAction")}
						</Button>
					</Group>
				</Group>
			</Stack>
		</Modal>
	);
}
