/**
 * 插件兼容：接入 [CC] / Codex / Devin 生态的外置插件。
 *
 * 页面只负责"扫描 → 展示贡献点 → 接入/断开"，运行时行为由既有服务承担。
 */

import {
	Alert,
	Badge,
	Button,
	Card,
	Code,
	Group,
	Loader,
	Paper,
	Stack,
	Switch,
	Table,
	Tabs,
	Text,
	TextInput,
	Title,
} from "@mantine/core";
import { IconAlertCircle, IconPlugConnected, IconPlugConnectedX, IconSearch, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type AttachedForeignPlugin,
	type ForeignPluginSummary,
	pluginCompatApi,
} from "../../lib/api/plugin-compat";

export const Route = createFileRoute("/settings/plugin-compat")({
	component: PluginCompatPage,
});

const FLAVOR_LABEL: Record<string, string> = {
	claude: "flavorClaude",
	codex: "flavorCodex",
	devin: "flavorDevin",
};

function PluginCompatPage() {
	const { t } = useTranslation("pluginCompat");
	const qc = useQueryClient();
	const [path, setPath] = useState("");
	const [plugin, setPlugin] = useState<ForeignPluginSummary | null>(null);
	const [busy, setBusy] = useState<"scan" | "attach" | "detach" | "toggle" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	/** 正在切换的那一行，避免整表按钮都跟着转圈。 */
	const [togglingId, setTogglingId] = useState<string | null>(null);

	const attachedQuery = useQuery({
		queryKey: ["plugin-compat", "attached"],
		queryFn: () => pluginCompatApi.listAttached(),
	});
	const attached: AttachedForeignPlugin[] = attachedQuery.data?.plugins ?? [];

	/** 插件 id 用 name 作为稳定键：清单里没有反向域名，name 是唯一可靠标识。 */
	const pluginId = plugin ? `compat.${plugin.name}` : "";

	const scan = async () => {
		setBusy("scan");
		setError(null);
		setNotice(null);
		setPlugin(null);
		try {
			const result = await pluginCompatApi.scan(path.trim());
			if (!result.compatible) {
				setError(result.reason || t("notCompatible"));
				return;
			}
			setPlugin(result.plugin);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	const attach = async () => {
		if (!plugin) return;
		setBusy("attach");
		setError(null);
		try {
			const result = await pluginCompatApi.attach(path.trim(), pluginId);
			setNotice(
				t("attached", { name: result.plugin.name }) +
					` (${result.sync.created + result.sync.updated} hooks)`,
			);
			// 接入改变了列表，刷新它。
			await qc.invalidateQueries({ queryKey: ["plugin-compat", "attached"] });
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	/** 列表行的启停：禁用保留登记与配置，只撤下运行时痕迹。 */
	const toggle = async (item: AttachedForeignPlugin, next: boolean) => {
		setTogglingId(item.pluginId);
		setError(null);
		try {
			const result = await pluginCompatApi.setEnabled(item.pluginId, next);
			setNotice(
				next
					? t("enabledNotice", {
							name: item.name,
							hooks: result.hooks ?? 0,
							mcp: result.mcpServers ?? 0,
						})
					: t("disabledNotice", {
							name: item.name,
							hooks: result.removed ?? 0,
							mcp: result.removedMcpServers ?? 0,
						}),
			);
			await qc.invalidateQueries({ queryKey: ["plugin-compat", "attached"] });
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setTogglingId(null);
		}
	};

	/** 列表行的断开：彻底移除登记与该插件的 hook / MCP。 */
	const detachRow = async (item: AttachedForeignPlugin) => {
		setTogglingId(item.pluginId);
		setError(null);
		try {
			const result = await pluginCompatApi.detach(item.pluginId);
			if (!result.completed) {
				// 部分完成时照实说明，避免用户以为已经清干净了。
				setError(
					t("detachIncomplete", {
						name: item.name,
						step: (result.completedSteps ?? []).join(", ") || result.detail || "unknown",
					}),
				);
			} else {
				setNotice(t("detached", { name: item.name, count: result.removed ?? 0 }));
			}
			await qc.invalidateQueries({ queryKey: ["plugin-compat", "attached"] });
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setTogglingId(null);
		}
	};

	const detach = async () => {
		if (!plugin) return;
		setBusy("detach");
		setError(null);
		try {
			const result = await pluginCompatApi.detach(pluginId);
			setNotice(t("detached", { name: plugin.name, count: result.removed }));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<Stack gap="md">
			<div>
				<Title order={3}>{t("title")}</Title>
				<Text size="sm" c="dimmed">
					{t("subtitle")}
				</Text>
			</div>

			<Group align="flex-end" wrap="nowrap">
				<TextInput
					style={{ flex: 1 }}
					label={t("path")}
					placeholder={t("scanPlaceholder")}
					value={path}
					onChange={(event) => setPath(event.currentTarget.value)}
				/>
				<Button
					leftSection={<IconSearch size={16} />}
					onClick={scan}
					loading={busy === "scan"}
					disabled={!path.trim()}
				>
					{t("scan")}
				</Button>
				<Button
					variant="light"
					leftSection={<IconPlugConnected size={16} />}
					onClick={attach}
					loading={busy === "attach"}
					disabled={!plugin}
				>
					{t("attach")}
				</Button>
				<Button
					variant="light"
					color="orange"
					leftSection={<IconPlugConnectedX size={16} />}
					onClick={detach}
					loading={busy === "detach"}
					disabled={!plugin}
				>
					{t("detach")}
				</Button>
			</Group>

			{error && (
				<Alert color="red" variant="light" icon={<IconAlertCircle size={18} />} withCloseButton onClose={() => setError(null)}>
					{error}
				</Alert>
			)}
			{notice && (
				<Alert color="green" variant="light" withCloseButton onClose={() => setNotice(null)}>
					{notice}
				</Alert>
			)}

			{busy === "scan" && (
				<Group justify="center" py="md">
					<Loader size="sm" />
					<Text size="sm" c="dimmed">
						{t("scanning")}
					</Text>
				</Group>
			)}

			{/* 已接入插件：三态开关（启用 / 禁用 / 未接入）的可见载体。 */}
			<div>
				<Title order={4} mb={4}>
					{t("attachedTitle")}
				</Title>
				<Text size="sm" c="dimmed" mb="sm">
					{t("attachedSubtitle")}
				</Text>
				{attachedQuery.isLoading ? (
					<Group justify="center" py="md">
						<Loader size="sm" />
					</Group>
				) : attached.length === 0 ? (
					<Paper withBorder p="lg" radius="md">
						<Text size="sm" c="dimmed">
							{t("attachedEmpty")}
						</Text>
					</Paper>
				) : (
					<Table striped withTableBorder>
						<Table.Thead>
							<Table.Tr>
								<Table.Th>{t("colName")}</Table.Th>
								<Table.Th>{t("colFlavor")}</Table.Th>
								<Table.Th>{t("colVersion")}</Table.Th>
								<Table.Th>{t("colStatus")}</Table.Th>
								<Table.Th>{t("colActions")}</Table.Th>
							</Table.Tr>
						</Table.Thead>
						<Table.Tbody>
							{attached.map((item) => (
								<Table.Tr key={item.pluginId}>
									<Table.Td>
										<Text size="sm" fw={500}>
											{item.name}
										</Text>
										<Text size="xs" c="dimmed" lineClamp={1}>
											{item.path}
										</Text>
									</Table.Td>
									<Table.Td>
										<Badge size="sm" variant="light">
											{t(FLAVOR_LABEL[item.flavor] ?? "flavorClaude")}
										</Badge>
									</Table.Td>
									<Table.Td>
										<Text size="sm">{item.version}</Text>
									</Table.Td>
									<Table.Td>
										<Switch
											size="sm"
											checked={item.enabled}
											disabled={togglingId !== null}
											onChange={(event) => toggle(item, event.currentTarget.checked)}
											label={item.enabled ? t("enabled") : t("disabled")}
										/>
									</Table.Td>
									<Table.Td>
										<Button
											size="xs"
											variant="light"
											color="orange"
											leftSection={<IconTrash size={14} />}
											disabled={togglingId !== null}
											onClick={() => detachRow(item)}
										>
											{t("detach")}
										</Button>
									</Table.Td>
								</Table.Tr>
							))}
						</Table.Tbody>
					</Table>
				)}
			</div>

			{!plugin && busy !== "scan" && (
				<Paper withBorder p="xl" radius="md">
					<Stack align="center" gap={4}>
						<Text fw={500}>{t("empty")}</Text>
						<Text size="sm" c="dimmed">
							{t("emptyHint")}
						</Text>
					</Stack>
				</Paper>
			)}

			{plugin && (
				<Card withBorder radius="md" p="md">
					<Group justify="space-between" align="flex-start" mb="sm">
						<div>
							<Group gap="xs">
								<Title order={4}>{plugin.name}</Title>
								<Badge variant="light">{t(FLAVOR_LABEL[plugin.flavor] ?? "flavorClaude")}</Badge>
								<Badge variant="outline">{plugin.version}</Badge>
							</Group>
							{plugin.description && (
								<Text size="sm" c="dimmed" mt={4} lineClamp={3}>
									{plugin.description}
								</Text>
							)}
							{plugin.author && (
								<Text size="xs" c="dimmed" mt={4}>
									{t("author")}: {plugin.author}
								</Text>
							)}
						</div>
					</Group>

					{plugin.diagnostics.length > 0 && (
						<Alert color="yellow" variant="light" mb="sm" title={t("diagnostics")}>
							<Stack gap={2}>
								{plugin.diagnostics.map((item) => (
									<Text size="xs" key={item}>
										{item}
									</Text>
								))}
							</Stack>
						</Alert>
					)}

					<Tabs defaultValue="hooks">
						<Tabs.List>
							<Tabs.Tab value="hooks">
								{t("hooks")} ({plugin.contributions.hooks.length})
							</Tabs.Tab>
							<Tabs.Tab value="skills">
								{t("skills")} ({plugin.contributions.skills.length})
							</Tabs.Tab>
							<Tabs.Tab value="mcp">
								{t("mcpServers")} ({plugin.contributions.mcpServers.length})
							</Tabs.Tab>
							<Tabs.Tab value="prompts">
								{t("prompts")} ({plugin.contributions.prompts.length})
							</Tabs.Tab>
							<Tabs.Tab value="agents">
								{t("agents")} ({plugin.contributions.agents.length})
							</Tabs.Tab>
						</Tabs.List>

						<Tabs.Panel value="hooks" pt="sm">
							{plugin.contributions.hooks.length === 0 ? (
								<Text size="sm" c="dimmed">
									{t("noHooks")}
								</Text>
							) : (
								<Table striped withTableBorder>
									<Table.Thead>
										<Table.Tr>
											<Table.Th>{t("event")}</Table.Th>
											<Table.Th>{t("matcher")}</Table.Th>
											<Table.Th>{t("source")}</Table.Th>
										</Table.Tr>
									</Table.Thead>
									<Table.Tbody>
										{plugin.contributions.hooks.map((hook) => (
											<Table.Tr key={hook.id}>
												<Table.Td>
													<Code>{hook.event}</Code>
												</Table.Td>
												<Table.Td>
													<Code>{hook.matcher || "*"}</Code>
												</Table.Td>
												<Table.Td>
													<Badge size="sm" variant="light">
														{t("providedBy", { name: plugin.name })}
													</Badge>
												</Table.Td>
											</Table.Tr>
										))}
									</Table.Tbody>
								</Table>
							)}
						</Tabs.Panel>

						<Tabs.Panel value="skills" pt="sm">
							{plugin.contributions.skills.length === 0 ? (
								<Text size="sm" c="dimmed">
									{t("noSkills")}
								</Text>
							) : (
								<Stack gap={6}>
									{plugin.contributions.skills.map((skill) => (
										<Group key={skill.id} gap="xs">
											<Badge variant="light">{skill.id}</Badge>
											<Code>{skill.path}</Code>
										</Group>
									))}
								</Stack>
							)}
						</Tabs.Panel>

						<Tabs.Panel value="mcp" pt="sm">
							{plugin.contributions.mcpServers.length === 0 ? (
								<Text size="sm" c="dimmed">
									{t("noMcp")}
								</Text>
							) : (
								<Table striped withTableBorder>
									<Table.Thead>
										<Table.Tr>
											<Table.Th>{t("mcpServers")}</Table.Th>
											<Table.Th>{t("transport")}</Table.Th>
											<Table.Th>{t("command")}</Table.Th>
										</Table.Tr>
									</Table.Thead>
									<Table.Tbody>
										{plugin.contributions.mcpServers.map((server) => (
											<Table.Tr key={server.id}>
												<Table.Td>{server.id}</Table.Td>
												<Table.Td>
													<Badge size="sm" variant="outline">
														{server.transport}
													</Badge>
												</Table.Td>
												<Table.Td>
													<Code>
														{[server.command, ...server.args].filter(Boolean).join(" ")}
													</Code>
												</Table.Td>
											</Table.Tr>
										))}
									</Table.Tbody>
								</Table>
							)}
						</Tabs.Panel>

						<Tabs.Panel value="prompts" pt="sm">
							{plugin.contributions.prompts.length === 0 ? (
								<Text size="sm" c="dimmed">
									—
								</Text>
							) : (
								<Stack gap={6}>
									{plugin.contributions.prompts.map((prompt) => (
										<Group key={prompt.id} gap="xs" wrap="nowrap">
											<Code>/{prompt.id}</Code>
											<Text size="sm" c="dimmed" lineClamp={1}>
												{prompt.description ?? prompt.path}
											</Text>
										</Group>
									))}
								</Stack>
							)}
						</Tabs.Panel>

						<Tabs.Panel value="agents" pt="sm">
							{plugin.contributions.agents.length === 0 ? (
								<Text size="sm" c="dimmed">
									—
								</Text>
							) : (
								<Stack gap={6}>
									{plugin.contributions.agents.map((agent) => (
										<Group key={agent.id} gap="xs" wrap="nowrap">
											<Badge variant="light">{agent.id}</Badge>
											<Text size="sm" c="dimmed" lineClamp={1}>
												{agent.description ?? agent.path}
											</Text>
										</Group>
									))}
								</Stack>
							)}
						</Tabs.Panel>
					</Tabs>
				</Card>
			)}
		</Stack>
	);
}