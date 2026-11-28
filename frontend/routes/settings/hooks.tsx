/**
 * 钩子管理：列出全部 hook，并标注来源（手动配置 / 由某插件提供）。
 */

import { Alert, Badge, Code, Group, Loader, Paper, Stack, Table, Text, Title } from "@mantine/core";
import { IconAlertCircle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { type HookRow, hooksApi } from "../../lib/api/plugin-compat";

export const Route = createFileRoute("/settings/hooks")({
	component: HooksPage,
});

function HooksPage() {
	const { t } = useTranslation("pluginCompat");
	const query = useQuery({
		queryKey: ["hooks", "all"],
		queryFn: () => hooksApi.listAll(),
	});

	const hooks: HookRow[] = query.data ?? [];

	return (
		<Stack gap="md">
			<div>
				<Title order={3}>{t("hooksTitle")}</Title>
				<Text size="sm" c="dimmed">
					{t("hooksSubtitle")}
				</Text>
			</div>

			{query.error && (
				<Alert color="red" variant="light" icon={<IconAlertCircle size={18} />}>
					{query.error instanceof Error ? query.error.message : String(query.error)}
				</Alert>
			)}

			{query.isLoading ? (
				<Group justify="center" py="xl">
					<Loader size="sm" />
				</Group>
			) : hooks.length === 0 ? (
				<Paper withBorder p="xl" radius="md">
					<Text size="sm" c="dimmed">
						{t("noHooks")}
					</Text>
				</Paper>
			) : (
				<Table striped highlightOnHover withTableBorder>
					<Table.Thead>
						<Table.Tr>
							<Table.Th>{t("event")}</Table.Th>
							<Table.Th>{t("matcher")}</Table.Th>
							<Table.Th>{t("command")}</Table.Th>
							<Table.Th>{t("source")}</Table.Th>
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{hooks.map((hook) => (
							<Table.Tr key={hook.id}>
								<Table.Td>
									<Code>{hook.event}</Code>
								</Table.Td>
								<Table.Td>
									<Code>{hook.matcher || "*"}</Code>
								</Table.Td>
								<Table.Td>
									<Text size="xs" lineClamp={1} ff="monospace">
										{hook.command ?? hook.url ?? "—"}
									</Text>
								</Table.Td>
								<Table.Td>
									{/* 来源列：插件提供的 hook 显示提供者，用户手配的显示手动配置 */}
									{hook.sourcePluginId ? (
										<Badge size="sm" variant="light" title={hook.sourcePluginId}>
											{t("providedBy", { name: hook.sourcePluginId.replace(/^compat\./, "") })}
										</Badge>
									) : (
										<Badge size="sm" variant="outline" color="gray">
											{t("sourceUser")}
										</Badge>
									)}
								</Table.Td>
							</Table.Tr>
						))}
					</Table.Tbody>
				</Table>
			)}
		</Stack>
	);
}