/**
 * 外置插件 tab：接入 [CC] / Codex / Devin 生态的外置插件。
 *
 * 由设置页 plugin-compat 迁移升级而来：
 * 顶部是宿主默认位置的自动发现列表（可一键接入），其下保留手动路径扫描与已接入列表。
 * 页面只负责"发现/扫描 → 展示贡献点 → 接入/断开"，运行时行为由既有服务承担。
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
import {
	IconAlertCircle,
	IconPlugConnected,
	IconPlugConnectedX,
	IconSearch,
	IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type AttachedForeignPlugin,
	type DiscoveredForeignPlugin,
	type ForeignPluginSummary,
	pluginCompatApi,
} from "../../lib/api/plugin-compat";

const FLAVOR_LABEL: Record<string, string> = {
	claude: "foreignPlugins.flavorClaude",
	codex: "foreignPlugins.flavorCodex",
	devin: "foreignPlugins.flavorDevin",
};

/** 自动发现行的状态：已接入+启用 / 已接入+禁用 / 未接入 / 无法识别。 */
function discoveredStatusKey(plugin: DiscoveredForeignPlugin): string {
	if (!plugin.compatible) return "foreignPlugins.statusIncompatible";
	if (plugin.attachedPluginId) {
		return plugin.enabled ? "foreignPlugins.statusAttachedEnabled" : "foreignPlugins.statusAttachedDisabled";
	}
	return "foreignPlugins.statusNotAttached";
}

function discoveredStatusColor(plugin: DiscoveredForeignPlugin): string {
	if (!plugin.compatible) return "gray";
	if (plugin.attachedPluginId) return plugin.enabled ? "teal" : "orange";
	return "blue";
}

export function ForeignPluginsTab() {
	const { t } = useTranslation("routines");
	const qc = useQueryClient();
	const [path, setPath] = useState("");
	const [plugin, setPlugin] = useState<ForeignPluginSummary | null>(null);
	const [busy, setBusy] = useState<"scan" | "attach" | "detach" | "toggle" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	/** 正在操作的那一行，避免整表按钮都跟着转圈。 */
	const [togglingId, setTogglingId] = useState<string | null>(null);

	// 自动发现与已接入共用 "plugin-compat" 前缀，invalidate 一个前缀即可同时刷新两边。
	const discoveredQuery = useQuery({
		queryKey: ["plugin-compat", "discovered"],
		queryFn: () => pluginCompatApi.listDiscovered(),
	});
	const discovered: DiscoveredForeignPlugin[] = discoveredQuery.data?.plugins ?? [];

	const attachedQuery = useQuery({
		queryKey: ["plugin-compat", "attached"],
		queryFn: () => pluginCompatApi.listAttached(),
	});
	const attached: AttachedForeignPlugin[] = attachedQuery.data?.plugins ?? [];

	const invalidateAll = async () => {
		await qc.invalidateQueries({ queryKey: ["plugin-compat"] });
	};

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
				setError(result.reason || t("foreignPlugins.notCompatible"));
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
				t("foreignPlugins.attached", { name: result.plugin.name }) +
					` (${result.sync.created + result.sync.updated} hooks)`,
			);
			await invalidateAll();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	/** 自动发现行的一键接入：路径已知，无需手动扫描。 */
	const attachDiscovered = async (item: DiscoveredForeignPlugin) => {
		const id = `compat.${item.name}`;
		setTogglingId(id);
		setError(null);
		try {
			const result = await pluginCompatApi.attach(item.path, id);
			setNotice(
				t("foreignPlugins.attached", { name: result.plugin.name }) +
					` (${result.sync.created + result.sync.updated} hooks)`,
			);
			await invalidateAll();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setTogglingId(null);
		}
	};

	/** 启停：禁用保留登记与配置，只撤下运行时痕迹。 */
	const toggle = async (item: { pluginId: string; name: string }, next: boolean) => {
		setTogglingId(item.pluginId);
		setError(null);
		try {
			const result = await pluginCompatApi.setEnabled(item.pluginId, next);
			setNotice(
				next
					? t("foreignPlugins.enabledNotice", {
							name: item.name,
							hooks: result.hooks ?? 0,
							mcp: result.mcpServers ?? 0,
						})
					: t("foreignPlugins.disabledNotice", {
							name: item.name,
							hooks: result.removed ?? 0,
							mcp: result.removedMcpServers ?? 0,
						}),
			);
			await invalidateAll();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setTogglingId(null);
		}
	};

	/** 断开：彻底移除登记与该插件的 hook / MCP。 */
	const detachRow = async (item: { pluginId: string; name: string }) => {
		setTogglingId(item.pluginId);
		setError(null);
		try {
			const result = await pluginCompatApi.detach(item.pluginId);
			if (!result.completed) {
				// 部分完成时照实说明，避免用户以为已经清干净了。
				setError(
					t("foreignPlugins.detachIncomplete", {
						name: item.name,
						step: (result.completedSteps ?? []).join(", ") || result.detail || "unknown",
					}),
				);
			} else {
				setNotice(t("foreignPlugins.detached", { name: item.name, count: result.removed ?? 0 }));
			}
			await invalidateAll();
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
			setNotice(t("foreignPlugins.detached", { name: plugin.name, count: result.removed }));
			await invalidateAll();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<Stack gap="md">
			<div>
				<Text size="sm" c="dimmed">
					{t("foreignPlugins.subtitle")}
				</Text>
			</div>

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

			{/* 自动发现：宿主默认安装位置扫到的插件。 */}
			<div>
				<Title order={4} mb={4}>
					{t("foreignPlugins.discoveredTitle")}
				</Title>
				<Text size="sm" c="dimmed" mb="sm">
					{t("foreignPlugins.discoveredSubtitle")}
				</Text>
				{discoveredQuery.isLoading ? (
					<Group justify="center" py="md">
						<Loader size="sm" />
					</Group>
				) : discovered.length === 0 ? (
					<Paper withBorder p="lg" radius="md">
						<Text size="sm" c="dimmed">
							{t("foreignPlugins.discoveredEmpty")}
						</Text>
					</Paper>
				) : (
					<Table striped withTableBorder>
						<Table.Thead>
							<Table.Tr>
								<Table.Th>{t("foreignPlugins.colName")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colFlavor")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colVersion")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colContributions")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colStatus")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colActions")}</Table.Th>
							</Table.Tr>
						</Table.Thead>
						<Table.Tbody>
							{discovered.map((item) => {
								const rowId = item.attachedPluginId ?? `compat.${item.name}`;
								return (
									<Table.Tr key={`${item.flavor}:${item.path}`}>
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
												{t(FLAVOR_LABEL[item.flavor] ?? "foreignPlugins.flavorClaude")}
											</Badge>
										</Table.Td>
										<Table.Td>
											<Text size="sm">{item.version}</Text>
										</Table.Td>
										<Table.Td>
											<Text size="xs" c="dimmed">
												{t("foreignPlugins.contributionsSummary", {
													skills: item.counts.skills,
													hooks: item.counts.hooks,
													mcp: item.counts.mcpServers,
												})}
											</Text>
										</Table.Td>
										<Table.Td>
											<Badge size="sm" variant="light" color={discoveredStatusColor(item)}>
												{t(discoveredStatusKey(item))}
											</Badge>
										</Table.Td>
										<Table.Td>
											<Group gap="xs" wrap="nowrap">
												{item.compatible && !item.attachedPluginId && (
													<Button
														size="xs"
														variant="light"
														leftSection={<IconPlugConnected size={14} />}
														disabled={togglingId !== null}
														loading={togglingId === rowId}
														onClick={() => attachDiscovered(item)}
													>
														{t("foreignPlugins.attach")}
													</Button>
												)}
												{item.attachedPluginId && (
													<>
														<Switch
															size="sm"
															checked={item.enabled ?? false}
															disabled={togglingId !== null}
															onChange={(event) =>
																toggle(
																	{ pluginId: item.attachedPluginId as string, name: item.name },
																	event.currentTarget.checked,
																)
															}
															label={
																item.enabled
																	? t("foreignPlugins.enabled")
																	: t("foreignPlugins.disabled")
															}
														/>
														<Button
															size="xs"
															variant="light"
															color="orange"
															leftSection={<IconTrash size={14} />}
															disabled={togglingId !== null}
															onClick={() =>
																detachRow({ pluginId: item.attachedPluginId as string, name: item.name })
															}
														>
															{t("foreignPlugins.detach")}
														</Button>
													</>
												)}
											</Group>
										</Table.Td>
									</Table.Tr>
								);
							})}
						</Table.Tbody>
					</Table>
				)}
			</div>

			{/* 手动接入：输入绝对路径扫描并接入。 */}
			<div>
				<Title order={4} mb={4}>
					{t("foreignPlugins.manualTitle")}
				</Title>
				<Text size="sm" c="dimmed" mb="sm">
					{t("foreignPlugins.manualSubtitle")}
				</Text>
				<Group align="flex-end" wrap="nowrap">
					<TextInput
						style={{ flex: 1 }}
						label={t("foreignPlugins.path")}
						placeholder={t("foreignPlugins.scanPlaceholder")}
						value={path}
						onChange={(event) => setPath(event.currentTarget.value)}
					/>
					<Button
						leftSection={<IconSearch size={16} />}
						onClick={scan}
						loading={busy === "scan"}
						disabled={!path.trim()}
					>
						{t("foreignPlugins.scan")}
					</Button>
					<Button
						variant="light"
						leftSection={<IconPlugConnected size={16} />}
						onClick={attach}
						loading={busy === "attach"}
						disabled={!plugin}
					>
						{t("foreignPlugins.attach")}
					</Button>
					<Button
						variant="light"
						color="orange"
						leftSection={<IconPlugConnectedX size={16} />}
						onClick={detach}
						loading={busy === "detach"}
						disabled={!plugin}
					>
						{t("foreignPlugins.detach")}
					</Button>
				</Group>

				{busy === "scan" && (
					<Group justify="center" py="md">
						<Loader size="sm" />
						<Text size="sm" c="dimmed">
							{t("foreignPlugins.scanning")}
						</Text>
					</Group>
				)}

				{!plugin && busy !== "scan" && (
					<Paper withBorder p="xl" radius="md" mt="sm">
						<Stack align="center" gap={4}>
							<Text fw={500}>{t("foreignPlugins.empty")}</Text>
							<Text size="sm" c="dimmed">
								{t("foreignPlugins.emptyHint")}
							</Text>
						</Stack>
					</Paper>
				)}

				{plugin && (
					<Card withBorder radius="md" p="md" mt="sm">
						<Group justify="space-between" align="flex-start" mb="sm">
							<div>
								<Group gap="xs">
									<Title order={4}>{plugin.name}</Title>
									<Badge variant="light">
										{t(FLAVOR_LABEL[plugin.flavor] ?? "foreignPlugins.flavorClaude")}
									</Badge>
									<Badge variant="outline">{plugin.version}</Badge>
								</Group>
								{plugin.description && (
									<Text size="sm" c="dimmed" mt={4} lineClamp={3}>
										{plugin.description}
									</Text>
								)}
								{plugin.author && (
									<Text size="xs" c="dimmed" mt={4}>
										{t("foreignPlugins.author")}: {plugin.author}
									</Text>
								)}
							</div>
						</Group>

						{plugin.diagnostics.length > 0 && (
							<Alert color="yellow" variant="light" mb="sm" title={t("foreignPlugins.diagnostics")}>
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
									{t("foreignPlugins.hooks")} ({plugin.contributions.hooks.length})
								</Tabs.Tab>
								<Tabs.Tab value="skills">
									{t("foreignPlugins.skills")} ({plugin.contributions.skills.length})
								</Tabs.Tab>
								<Tabs.Tab value="mcp">
									{t("foreignPlugins.mcpServers")} ({plugin.contributions.mcpServers.length})
								</Tabs.Tab>
								<Tabs.Tab value="prompts">
									{t("foreignPlugins.prompts")} ({plugin.contributions.prompts.length})
								</Tabs.Tab>
								<Tabs.Tab value="agents">
									{t("foreignPlugins.agents")} ({plugin.contributions.agents.length})
								</Tabs.Tab>
							</Tabs.List>

							<Tabs.Panel value="hooks" pt="sm">
								{plugin.contributions.hooks.length === 0 ? (
									<Text size="sm" c="dimmed">
										{t("foreignPlugins.noHooks")}
									</Text>
								) : (
									<Table striped withTableBorder>
										<Table.Thead>
											<Table.Tr>
												<Table.Th>{t("foreignPlugins.event")}</Table.Th>
												<Table.Th>{t("foreignPlugins.matcher")}</Table.Th>
												<Table.Th>{t("foreignPlugins.source")}</Table.Th>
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
															{t("foreignPlugins.providedBy", { name: plugin.name })}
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
										{t("foreignPlugins.noSkills")}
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
										{t("foreignPlugins.noMcp")}
									</Text>
								) : (
									<Table striped withTableBorder>
										<Table.Thead>
											<Table.Tr>
												<Table.Th>{t("foreignPlugins.mcpServers")}</Table.Th>
												<Table.Th>{t("foreignPlugins.transport")}</Table.Th>
												<Table.Th>{t("foreignPlugins.command")}</Table.Th>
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
			</div>

			{/* 已接入插件：三态开关（启用 / 禁用 / 未接入）的可见载体。 */}
			<div>
				<Title order={4} mb={4}>
					{t("foreignPlugins.attachedTitle")}
				</Title>
				<Text size="sm" c="dimmed" mb="sm">
					{t("foreignPlugins.attachedSubtitle")}
				</Text>
				{attachedQuery.isLoading ? (
					<Group justify="center" py="md">
						<Loader size="sm" />
					</Group>
				) : attached.length === 0 ? (
					<Paper withBorder p="lg" radius="md">
						<Text size="sm" c="dimmed">
							{t("foreignPlugins.attachedEmpty")}
						</Text>
					</Paper>
				) : (
					<Table striped withTableBorder>
						<Table.Thead>
							<Table.Tr>
								<Table.Th>{t("foreignPlugins.colName")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colFlavor")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colVersion")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colStatus")}</Table.Th>
								<Table.Th>{t("foreignPlugins.colActions")}</Table.Th>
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
											{t(FLAVOR_LABEL[item.flavor] ?? "foreignPlugins.flavorClaude")}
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
											label={
												item.enabled ? t("foreignPlugins.enabled") : t("foreignPlugins.disabled")
											}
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
											{t("foreignPlugins.detach")}
										</Button>
									</Table.Td>
								</Table.Tr>
							))}
						</Table.Tbody>
					</Table>
				)}
			</div>
		</Stack>
	);
}
