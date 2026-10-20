/**
 * Pick several narrators and download them as one archive.
 *
 * The archive holds a NarraFork JSON per narrator plus a manifest, so it can be
 * re-imported elsewhere in one go. Selection is deliberately explicit rather than
 * "export everything I can read": a bulk export of dozens of long transcripts is a
 * large download the user should have asked for by name.
 */
import {
	Alert,
	Button,
	Checkbox,
	Group,
	Modal,
	ScrollArea,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconDownload } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import type { BatchManifestEntry } from "../../../lib/api/session-interchange";
import { describeApiError } from "../../../lib/api-error";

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

export function BatchExportModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
	const { t } = useTranslation("narrators");
	const { t: te } = useTranslation("errors");
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [failures, setFailures] = useState<BatchManifestEntry[] | null>(null);

	// The ordinary list endpoint already enforces what this user may read, so the
	// picker cannot offer a narrator the export would then refuse.
	const list = useQuery({
		queryKey: ["narrators", "batch-export-picker"],
		queryFn: () => api.listNarrators(),
		enabled: opened,
	});

	const candidates = useMemo(() => {
		const rows = (list.data ?? []) as Array<{ id: string; title?: string | null }>;
		const needle = query.trim().toLowerCase();
		const filtered = needle
			? rows.filter((row) => (row.title ?? "").toLowerCase().includes(needle))
			: rows;
		return filtered.map((row) => ({
			value: row.id,
			label: row.title?.trim() || row.id,
		}));
	}, [list.data, query]);

	const mutation = useMutation({
		mutationFn: async () => api.downloadBatchSessionExport(selected),
		onSuccess: (result) => {
			saveBlob(result.blob, result.fileName);
			// A batch may skip narrators that failed to export; the manifest says which
			// so the user is not left believing everything was included.
			const failed = result.manifest.filter((entry) => entry.error);
			setFailures(failed.length > 0 ? failed : null);
			if (failed.length === 0) {
				setSelected([]);
				onClose();
			}
		},
		onError: (error) => {
			notifications.show({
				title: t("sessionInterchange.batchExportErrorTitle"),
				message: describeApiError(error, te, t("sessionInterchange.batchExportError")).message,
				color: "red",
			});
		},
	});

	const disabled = selected.length === 0 || mutation.isPending;

	return (
		<Modal
			opened={opened}
			onClose={() => {
				if (mutation.isPending) return;
				setFailures(null);
				onClose();
			}}
			title={t("sessionInterchange.batchExportTitle")}
			size="lg"
		>
			<Stack gap="md">
				<Text size="xs" c="dimmed">
					{t("sessionInterchange.batchExportDescription")}
				</Text>
				<TextInput
					placeholder={t("sessionInterchange.batchExportSearch")}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
				/>
				<ScrollArea.Autosize mah={320}>
					<Checkbox.Group value={selected} onChange={setSelected}>
						<Stack gap={6}>
							{candidates.map((candidate) => (
								<Checkbox key={candidate.value} value={candidate.value} label={candidate.label} />
							))}
						</Stack>
					</Checkbox.Group>
				</ScrollArea.Autosize>
				{failures ? (
					<Alert
						color="yellow"
						icon={<IconAlertTriangle size={16} />}
						title={t("sessionInterchange.batchExportPartialTitle")}
					>
						<Stack gap={4}>
							{failures.map((entry) => (
								<Text key={entry.narratorId} size="xs">
									{entry.narratorId}: {entry.error}
								</Text>
							))}
						</Stack>
					</Alert>
				) : null}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose} disabled={mutation.isPending}>
						{t("sessionInterchange.batchExportCancel")}
					</Button>
					<Button
						leftSection={<IconDownload size={16} />}
						onClick={() => mutation.mutate()}
						loading={mutation.isPending}
						disabled={disabled}
					>
						{t("sessionInterchange.batchExportAction", { count: selected.length })}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
