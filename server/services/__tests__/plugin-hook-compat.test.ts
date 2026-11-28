/**
 * 外置插件兼容的 hook 适配点。
 *
 * 覆盖三件事：matcher 从"字符串相等"升级为"正则"（同时兼容历史字面量写法）、
 * 插件来源的 hook 能拿到 PLUGIN_ROOT 系列环境变量、非插件 hook 环境不变。
 */

import { describe, expect, test } from "bun:test";
import { matchesMatcher } from "../hook-service";
import { pluginRootEnv, resolvePluginPackageRoot } from "../plugin-root-resolver";

describe("matchesMatcher：正则语义", () => {
	test("空 matcher 命中全部工具（历史行为）", () => {
		expect(matchesMatcher("", "Bash")).toBe(true);
		expect(matchesMatcher(null, "Bash")).toBe(true);
		expect(matchesMatcher(undefined, "Bash")).toBe(true);
		// Stop 之类没有工具名的事件也命中。
		expect(matchesMatcher("", undefined)).toBe(true);
	});

	test("裸工具名仍按字面量命中（老配置不回归）", () => {
		expect(matchesMatcher("Bash", "Bash")).toBe(true);
		expect(matchesMatcher("Bash", "Read")).toBe(false);
	});

	test("外置插件常见的正则写法能命中", () => {
		// privacy-guard / sdd 的写法
		expect(matchesMatcher("^exec$", "exec")).toBe(true);
		expect(matchesMatcher("^exec$", "execute")).toBe(false);
		expect(matchesMatcher("^(edit|write|apply_patch)$", "write")).toBe(true);
		expect(matchesMatcher("^(edit|write|apply_patch)$", "apply_patch")).toBe(true);
		expect(matchesMatcher("^(edit|write|apply_patch)$", "Read")).toBe(false);
		// mc-testkit 的写法（大小写混排的备选项）
		expect(matchesMatcher("Edit|Write|MultiEdit|edit|write|notebook_edit", "Edit")).toBe(true);
		expect(matchesMatcher("Edit|Write|MultiEdit|edit|write|notebook_edit", "notebook_edit")).toBe(
			true,
		);
		expect(matchesMatcher("Edit|Write|MultiEdit|edit|write|notebook_edit", "Read")).toBe(false);
	});

	test("没有工具名时，非空 matcher 不命中", () => {
		expect(matchesMatcher("Bash", undefined)).toBe(false);
	});

	test("非法正则退化为字面量比较，不抛错", () => {
		// 未闭合的括号是非法正则
		expect(matchesMatcher("a(b", "a(b")).toBe(true);
		expect(matchesMatcher("a(b", "ab")).toBe(false);
	});
});

describe("pluginRootEnv", () => {
	test("插件来源：四种生态的变量名都给到，值指向包根", () => {
		const env = pluginRootEnv("com.example.plugin", "/plugins/packages/x/1.0.0/abc");
		expect(env).toEqual({
			NARRAFORK_PLUGIN_ROOT: "/plugins/packages/x/1.0.0/abc",
			PLUGIN_ROOT: "/plugins/packages/x/1.0.0/abc",
			CLAUDE_PLUGIN_ROOT: "/plugins/packages/x/1.0.0/abc",
			DEVIN_PLUGIN_ROOT: "/plugins/packages/x/1.0.0/abc",
		});
	});

	test("用户自建 hook（无插件 id）不注入任何变量", () => {
		expect(pluginRootEnv(null, null)).toEqual({});
		expect(pluginRootEnv(undefined, undefined)).toEqual({});
		expect(pluginRootEnv("", "")).toEqual({});
	});

	test("有插件 id 但包根解析失败时不注入，避免给出错误路径", () => {
		expect(pluginRootEnv("com.example.plugin", null)).toEqual({});
	});
});

describe("resolvePluginPackageRoot", () => {
	test("未知插件返回 null（hook 按无插件根执行）", () => {
		expect(resolvePluginPackageRoot("com.nonexistent.plugin")).toBeNull();
		expect(resolvePluginPackageRoot("")).toBeNull();
		expect(resolvePluginPackageRoot(null)).toBeNull();
	});
});

describe("外置插件的包根解析", () => {
	/**
	 * 外置插件不复制进 `<root>/packages`，而是原地引用接入目录，登记在
	 * `foreign-plugins.json`。这里验证解析器确实读那份登记——漏掉这一步时，
	 * 插件 hook 拿不到 PLUGIN_ROOT，`${PLUGIN_ROOT}` 判空后整条命令被跳过，
	 * 护栏静默失效（真实踩过）。
	 */
	test("按 foreign-plugins.json 找到接入目录", async () => {
		const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");

		const home = mkdtempSync(join(tmpdir(), "nf-foreign-root-"));
		const pluginsDir = join(home, "plugins");
		const pluginDir = join(home, "my-plugin");
		mkdirSync(pluginsDir, { recursive: true });
		mkdirSync(pluginDir, { recursive: true });
		writeFileSync(
			join(pluginsDir, "foreign-plugins.json"),
			JSON.stringify({ version: 1, plugins: [{ pluginId: "compat.demo", path: pluginDir }] }),
		);

		const previous = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
		try {
			// 路径在模块导入时解析，因此这里重置模块缓存后重新导入，确保读到新 home。
			const resolved = await import(
				`../plugin-root-resolver.ts?foreign=${encodeURIComponent(home)}`
			);
			expect(resolved.resolvePluginPackageRoot("compat.demo")).toBe(pluginDir);
			// 未登记的 id 仍然是 null，不会瞎猜路径。
			expect(resolved.resolvePluginPackageRoot("compat.other")).toBeNull();
		} finally {
			if (previous === undefined) delete process.env.NARRAFORK_HOME;
			else process.env.NARRAFORK_HOME = previous;
		}
	});
});
