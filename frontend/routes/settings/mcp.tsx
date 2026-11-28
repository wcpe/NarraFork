/**
 * MCP 服务管理：列出已配置的 MCP server，并标注来源。
 */

import { Alert, Badge, Code, Group, Loader, Paper, Stack, Table, Text, Title } from "@mantine/core";
import { IconAlertCircle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { type McpServerStatus, mcpCompatApi } from "../../lib/api/plugin-compat";

export const Route = createFileRoute("/settings/mcp")({
	component: McpPage,
});

function McpPage() {
	const { t } = useTranslation("pluginCompat");
	const query = useQuery({
		queryKey: ["mcp", "servers"],
		queryFn: () => mcpCompatApi.listServers(),
	});

	const servers: McpServerStatus[] = query.data?.servers ?? [];

	return (
		<Stack gap="md">
			<div>
				<Title order={3}>{t("mcpTitle")}</Title>
				<Text size="sm" c="dimmed">
					{t("mcpSubtitle")}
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
			) : servers.length === 0 ? (
				<Paper withBorder p="xl" radius="md">
					<Text size="sm" c="dimmed">
						{t("noMcp")}
					</Text>
				</Paper>
			) : (
				<Table striped highlightOnHover withTableBorder>
					<Table.Thead>
						<Table.Tr>
							<Table.Th>{t("mcpServers")}</Table.Th>
							<Table.Th>{t("transport")}</Table.Th>
							<Table.Th>{t("command")}</Table.Th>
							<Table.Th>{t("source")}</Table.Th>
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{servers.map((server) => (
							<Table.Tr key={server.id}>
								<Table.Td>
									<Text size="sm" fw={500}>
										{server.name ?? server.id}
									</Text>
								</Table.Td>
								<Table.Td>
									<Badge size="sm" variant="outline">
										{server.transport ?? "stdio"}
									</Badge>
								</Table.Td>
								<Table.Td>
									<Code>
										{[server.command, ...(server.args ?? [])].filter(Boolean).join(" ") ||
											server.url ||
											"—"}
									</Code>
								</Table.Td>
								<Table.Td>
									{server.sourcePluginId ? (
										<Badge size="sm" variant="light">
											{t("providedBy", {
												name: server.sourcePluginId.replace(/^compat\./, ""),
											})}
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