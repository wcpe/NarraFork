/**
 * 技能管理：列出可用技能，并标注来源。
 */

import { Alert, Badge, Group, Loader, Paper, Stack, Table, Text, Title } from "@mantine/core";
import { IconAlertCircle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { type SkillListEntry, skillsCompatApi } from "../../lib/api/plugin-compat";

export const Route = createFileRoute("/settings/skills")({
	component: SkillsPage,
});

function SkillsPage() {
	const { t } = useTranslation("pluginCompat");
	const query = useQuery({
		queryKey: ["skills", "global"],
		queryFn: () => skillsCompatApi.list(),
	});

	const skills: SkillListEntry[] = query.data ?? [];

	return (
		<Stack gap="md">
			<div>
				<Title order={3}>{t("skillsTitle")}</Title>
				<Text size="sm" c="dimmed">
					{t("skillsSubtitle")}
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
			) : skills.length === 0 ? (
				<Paper withBorder p="xl" radius="md">
					<Text size="sm" c="dimmed">
						{t("noSkills")}
					</Text>
				</Paper>
			) : (
				<Table striped highlightOnHover withTableBorder>
					<Table.Thead>
						<Table.Tr>
							<Table.Th>{t("skills")}</Table.Th>
							<Table.Th>{t("path")}</Table.Th>
							<Table.Th>{t("source")}</Table.Th>
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{skills.map((skill) => (
							<Table.Tr key={skill.name}>
								<Table.Td>
									<Text size="sm" fw={500}>
										{skill.name}
									</Text>
									<Text size="xs" c="dimmed" lineClamp={2}>
										{skill.description}
									</Text>
								</Table.Td>
								<Table.Td>
									<Text size="xs" c="dimmed" ff="monospace" lineClamp={1}>
										{skill.location}
									</Text>
								</Table.Td>
								<Table.Td>
									{skill.sourcePluginId ? (
										<Badge size="sm" variant="light">
											{t("providedBy", {
												name: skill.sourcePluginId.replace(/^compat\./, ""),
											})}
										</Badge>
									) : (
										<Badge size="sm" variant="outline" color="gray">
											{t("builtin")}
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