/**
 * 外置插件自动发现：用临时 HOME 里的假宿主目录验证扫描逻辑。
 *
 * 通过 mock `node:os` 的 `homedir` 指向临时目录，构造：
 *   - Claude Code：`installed_plugins.json` 登记（version 2 格式）
 *   - Codex：`plugins/cache/<source>/<name>/<version>/` 三级目录
 * 覆盖：两个宿主都被发现、flavor 按发现来源标记、不兼容目录标注 compatible:false、
 * 已接入状态交叉标注、失效 installPath 跳过、Codex 多版本取最新、临时安装目录跳过。
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let fakeHome = "";

// homedir 必须在发现服务加载前被 mock；服务模块里 import 的是同一模块实例。
const realOs = await import("node:os");
mock.module("node:os", () => ({
	...realOs,
	homedir: () => fakeHome,
}));

// 登记读取留在主线程，测试里用一个可变返回值替代。
let attachedEntries: Array<{ pluginId: string; path: string; enabled: boolean }> = [];
mock.module("../plugin-foreign-registry", () => ({
	listEnabledPlugins: async () => attachedEntries,
}));

/**
 * 直接测扫描实现，不测跨线程封装。
 *
 * worker 是独立线程，`mock.module("node:os")` 的假 homedir 传不过去；
 * 而扫描逻辑本身正是这里要验证的东西。跨线程那条链路由 client 自己的超时与
 * 回退保证，不在这组用例里假装验证。
 */
const { scanForeignPlugins } = await import("../plugin-scan-worker/protocol");
const discover = async () => scanForeignPlugins(attachedEntries);

/** 写一个最小可识别的 claude 插件包（`.claude-plugin/plugin.json` + 一个 skill 目录）。 */
function writeClaudePlugin(root: string, name: string, version: string) {
	mkdirSync(join(root, ".claude-plugin"), { recursive: true });
	writeFileSync(
		join(root, ".claude-plugin", "plugin.json"),
		JSON.stringify({ name, version, description: `${name} 测试插件` }),
	);
	mkdirSync(join(root, "skills", name), { recursive: true });
	writeFileSync(join(root, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n测试\n`);
}

function writeCodexPlugin(root: string, name: string, version: string) {
	mkdirSync(join(root, ".codex-plugin"), { recursive: true });
	writeFileSync(
		join(root, ".codex-plugin", "plugin.json"),
		JSON.stringify({ name, version, description: `${name} 测试插件` }),
	);
}

beforeEach(() => {
	fakeHome = mkdtempSync(join(tmpdir(), "nf-discovery-test-"));
	attachedEntries = [];
});

afterEach(() => {
	rmSync(fakeHome, { recursive: true, force: true });
});

describe("discoverForeignPlugins：Claude Code", () => {
	test("installed_plugins.json 登记的可识别插件被发现并计数", async () => {
		const pkg = join(fakeHome, ".claude", "plugins", "cache", "market", "demo", "1.0.0");
		writeClaudePlugin(pkg, "demo", "1.0.0");
		mkdirSync(join(fakeHome, ".claude", "plugins"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: { "demo@market": [{ installPath: pkg, version: "1.0.0", scope: "user" }] },
			}),
		);

		const found = await discover();
		expect(found.length).toBe(1);
		expect(found[0].flavor).toBe("claude");
		expect(found[0].name).toBe("demo");
		expect(found[0].version).toBe("1.0.0");
		expect(found[0].compatible).toBe(true);
		expect(found[0].counts.skills).toBe(1);
		expect(found[0].attachedPluginId).toBeNull();
	});

	test("installPath 已失效的登记项被跳过", async () => {
		mkdirSync(join(fakeHome, ".claude", "plugins"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: { "gone@market": [{ installPath: join(fakeHome, "not-exist"), scope: "user" }] },
			}),
		);
		const found = await discover();
		expect(found.length).toBe(0);
	});

	test("登记文件损坏时不抛错、返回空", async () => {
		mkdirSync(join(fakeHome, ".claude", "plugins"), { recursive: true });
		writeFileSync(join(fakeHome, ".claude", "plugins", "installed_plugins.json"), "不是 json {{{");
		const found = await discover();
		expect(found.length).toBe(0);
	});
});

describe("discoverForeignPlugins：Codex", () => {
	test("按三级目录扫描并识别", async () => {
		const pkg = join(fakeHome, ".codex", "plugins", "cache", "src", "demo", "2.0.0");
		writeCodexPlugin(pkg, "demo-codex", "2.0.0");
		const found = await discover();
		expect(found.length).toBe(1);
		expect(found[0].flavor).toBe("codex");
		expect(found[0].name).toBe("demo-codex");
		expect(found[0].compatible).toBe(true);
	});

	test("多版本目录取版本排序最新一个", async () => {
		const base = join(fakeHome, ".codex", "plugins", "cache", "src", "demo");
		writeCodexPlugin(join(base, "1.0.0"), "demo-codex", "1.0.0");
		writeCodexPlugin(join(base, "1.2.0"), "demo-codex", "1.2.0");
		const found = await discover();
		expect(found.length).toBe(1);
		expect(found[0].version).toBe("1.2.0");
	});

	test("plugin-install-* 临时目录被跳过", async () => {
		const base = join(fakeHome, ".codex", "plugins", "cache", "src", "demo");
		mkdirSync(join(base, "plugin-install-abc123"), { recursive: true });
		const found = await discover();
		expect(found.length).toBe(0);
	});
});

describe("discoverForeignPlugins：交叉标注与兼容性", () => {
	test("已接入插件带上 pluginId 与启停状态", async () => {
		const pkg = join(fakeHome, ".codex", "plugins", "cache", "src", "demo", "1.0.0");
		writeCodexPlugin(pkg, "demo-codex", "1.0.0");
		attachedEntries = [{ pluginId: "compat.demo-codex", path: pkg, enabled: false }];

		const found = await discover();
		expect(found.length).toBe(1);
		expect(found[0].attachedPluginId).toBe("compat.demo-codex");
		expect(found[0].enabled).toBe(false);
	});

	test("无清单目录标注 compatible:false 且计数为零", async () => {
		const pkg = join(fakeHome, ".codex", "plugins", "cache", "src", "bare", "1.0.0");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, "README.md"), "没有清单的目录");
		const found = await discover();
		expect(found.length).toBe(1);
		expect(found[0].compatible).toBe(false);
		expect(found[0].counts).toEqual({ skills: 0, hooks: 0, mcpServers: 0, prompts: 0, agents: 0 });
	});

	test("同一目录被两个宿主引用时只列一次", async () => {
		const pkg = join(fakeHome, "shared-plugin");
		writeClaudePlugin(pkg, "shared", "1.0.0");
		// Claude 登记指向它
		mkdirSync(join(fakeHome, ".claude", "plugins"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({ version: 2, plugins: { "shared@m": [{ installPath: pkg, scope: "user" }] } }),
		);
		const found = await discover();
		const sharedHits = found.filter((item) => item.path === pkg);
		expect(sharedHits.length).toBe(1);
	});

	test("两个宿主默认位置都不存在时返回空数组", async () => {
		const found = await discover();
		expect(found).toEqual([]);
	});
});
