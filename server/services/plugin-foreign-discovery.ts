/**
 * 外置插件自动发现：扫描 Claude Code / Codex 的默认插件安装位置。
 *
 * 两个宿主的实际布局（实测）：
 *
 *   Claude Code
 *     ~/.claude/plugins/installed_plugins.json   — version 2 登记，installPath 直接可用
 *     ~/.claude/plugins/cache/<marketplace>/<name>/<version>/   — 实际包目录
 *
 *   Codex
 *     ~/.codex/plugins/cache/<source>/<name>/<version>/   — 无登记文件，按目录结构扫描
 *
 * 这里只负责"找到候选目录"，是否可适配仍由 `readForeignPlugin` 判定，
 * 接入状态由登记（foreign-plugins.json）交叉标注。扫描不缓存：
 * 用户刚装完插件就打开页面时应当立即可见。具体实现在 `plugin-scan-worker/`。
 */

import { listEnabledPlugins } from "./plugin-foreign-registry";
import { scanForeignPluginsOffThread } from "./plugin-scan-worker/client";

/** 一个被发现的外置插件候选。 */
export interface DiscoveredForeignPlugin {
	/** 插件包根目录绝对路径（接入时直接用）。 */
	path: string;
	/** 宿主生态。 */
	flavor: "claude" | "codex";
	/** 清单里的名字；目录无法识别时为目录名。 */
	name: string;
	version: string;
	description?: string;
	/** 该目录是否通过了适配器识别。 */
	compatible: boolean;
	/** 已接入时的稳定 id（`compat.<name>`），未接入为 null。 */
	attachedPluginId: string | null;
	/** 已接入时的启停状态；未接入为 null。 */
	enabled: boolean | null;
	/** 贡献点数量概览，供列表展示（未识别时全 0）。 */
	counts: { skills: number; hooks: number; mcpServers: number; prompts: number; agents: number };
}

/**
 * 扫描两个宿主的默认安装位置，返回全部候选（含识别失败的，方便界面提示）。
 *
 * 接入状态按"路径相等"匹配登记：同一目录可能同时被 Claude 与 Codex 引用
 * （wcpe 市场就是两边都装），此时只列一次。
 *
 * 实际扫描在 worker 线程里跑：`scanForeignPlugins` 全程同步 IO，本机实测约 1.3 秒，
 * 留在主线程会把 HTTP、WebSocket 与正在跑的会话一起冻住。
 * 登记读取留在主线程（worker 不碰设置与数据库），只把结果传进去。
 *
 * 已接入但已不在任何宿主默认位置的（例如手动接入的开发目录）不在此列出——
 * 它们由"已接入列表"展示，发现列表只回答"宿主装了什么"。
 */
export async function discoverForeignPlugins(): Promise<DiscoveredForeignPlugin[]> {
	const attached = await listEnabledPlugins();
	return scanForeignPluginsOffThread(
		attached.map((item) => ({ path: item.path, pluginId: item.pluginId, enabled: item.enabled })),
	);
}
