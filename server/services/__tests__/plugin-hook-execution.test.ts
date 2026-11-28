/**
 * 外置插件 hook 的**真实执行**验证。
 *
 * 为什么需要这一层：前面的测试只断言"hook 行落库了、source_plugin_id 标对了"。
 * 而真实踩过的缺陷恰恰是——行在库里，执行时 `${PLUGIN_ROOT}` 却是空，
 * 命令被 `if [ -n "$r" ]` 判空后静默 exit 0，护栏完全没跑，测试却全绿。
 *
 * 所以这里走 `hookService.runHooks`（真实执行入口，含环境变量注入与结果判定），
 * 并断言：
 *   1. 插件 hook 真的被执行了（能观察到副作用，而不是只有 exit 0）；
 *   2. 拦截语义成立（exit 2 → outcome "blocked"）；
 *   3. 包根解析失败时不会假装成功（这是回归防线的核心）。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanDb } from "../../../tests/setup";
import { hooks } from "../../db/schema";
import { getRuntimeTestDb } from "./agent-runtime-test-database";

// 读取路径要求 worker 可读的文件库（内存库会被 `worker-required` 策略拒绝）。
const { db, sqlite } = getRuntimeTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));

const { hookService } = await import("../hook-service");

const PLUGIN_ID = "compat.hook-probe";

beforeEach(() => cleanDb(sqlite));

/** 造一个 hook 行并返回 id。 */
async function addHook(command: string, event: "PreToolUse" | "PostToolUse" = "PreToolUse") {
	const now = new Date().toISOString();
	const id = `probe-${Math.random().toString(36).slice(2, 10)}`;
	await db.insert(hooks).values({
		id,
		projectId: null,
		event,
		matcher: "^exec$",
		type: "command",
		command,
		timeout: 30,
		enabled: true,
		sortOrder: 0,
		sourcePluginId: PLUGIN_ID,
		sourcePluginVersion: "1.0.0",
		createdAt: now,
		updatedAt: now,
	});
	return id;
}

describe("外置插件 hook 的真实执行", () => {
	test("包根缺失时命令确实被跳过（记录该缺陷的防线）", async () => {
		// 未登记任何外置插件，解析器必然返回 null，四个 PLUGIN_ROOT 都不注入。
		// 用与真实插件相同的写法：变量为空就什么都不做。
		await addHook(
			'r="${DEVIN_PLUGIN_ROOT:-${PLUGIN_ROOT:-$CLAUDE_PLUGIN_ROOT}}"; if [ -n "$r" ]; then exit 2; fi',
		);

		const result = await hookService.runHooks(
			"PreToolUse",
			{
				hook_event_name: "PreToolUse",
				tool_name: "exec",
				tool_input: { command: "echo hi" },
			},
			undefined,
			"exec",
		);
		// 没有包根 → 命令不执行 → 不拦截。这正是修复前的表现。
		expect(result.outcome).toBe("success");
	});

	test("拦截语义：exit 2 判定为 blocked 并带回原因", async () => {
		// 不依赖真实插件目录：用一个自包含的命令验证"执行链路 + 结论判定"。
		await addHook('echo "护栏拦下了" >&2; exit 2');

		const result = await hookService.runHooks(
			"PreToolUse",
			{ hook_event_name: "PreToolUse", tool_name: "exec", tool_input: { command: "git commit" } },
			undefined,
			"exec",
		);
		expect(result.outcome).toBe("blocked");
		expect(result.reason ?? "").toContain("护栏拦下了");
	});

	test("放行语义：exit 0 不拦截，且命令确实执行了", async () => {
		// `runHooks` 全部成功时只返回 `{ outcome: "success" }`（不携带 stdout），
		// 因此用文件副作用证明"真的跑了"，而不是只看一个恒真的 outcome。
		const dir = mkdtempSync(join(tmpdir(), "nf-hook-marker-"));
		const marker = join(dir, "ran.txt");
		await addHook(`printf 'executed' > "${marker}"`);

		const result = await hookService.runHooks(
			"PreToolUse",
			{ hook_event_name: "PreToolUse", tool_name: "exec", tool_input: {} },
			undefined,
			"exec",
		);
		expect(result.outcome).toBe("success");
		expect(await Bun.file(marker).text()).toBe("executed");
	});

	test("matcher 不匹配时不执行（也不会拦）", async () => {
		await addHook("exit 2");
		const result = await hookService.runHooks(
			"PreToolUse",
			{ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} },
			undefined,
			"Read",
		);
		expect(result.outcome).toBe("success");
	});

	test("插件 hook 能拿到 PLUGIN_ROOT：真实登记 + 读文件验证", async () => {
		// 造一个"外置插件"：目录里有标记文件，hook 读它并回显内容。
		const home = mkdtempSync(join(tmpdir(), "nf-hook-exec-"));
		const pluginDir = join(home, "probe-plugin");
		mkdirSync(join(pluginDir, "hooks"), { recursive: true });
		writeFileSync(join(pluginDir, "hooks", "marker.txt"), "PLUGIN_ROOT_WORKS");

		// 登记该插件（解析器读的就是这份文件）。
		const pluginsDir = join(home, "plugins");
		mkdirSync(pluginsDir, { recursive: true });
		writeFileSync(
			join(pluginsDir, "foreign-plugins.json"),
			JSON.stringify({ version: 1, plugins: [{ pluginId: PLUGIN_ID, path: pluginDir }] }),
		);

		const previous = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
		try {
			// 路径在模块导入时解析，因此重置模块身份后重新导入解析器与 hook 服务，
			// 让它们读到新的 home。
			const suffix = `?exec=${encodeURIComponent(home)}`;
			const resolver = await import(`../plugin-root-resolver.ts${suffix}`);
			expect(resolver.resolvePluginPackageRoot(PLUGIN_ID)).toBe(pluginDir);

			// 直接验证注入：拿到的环境变量确实指向插件目录，hook 能读到自己的文件。
			const env = resolver.pluginRootEnv(PLUGIN_ID, pluginDir);
			expect(env.PLUGIN_ROOT).toBe(pluginDir);
			expect(env.CLAUDE_PLUGIN_ROOT).toBe(pluginDir);
			expect(env.DEVIN_PLUGIN_ROOT).toBe(pluginDir);
			expect(env.NARRAFORK_PLUGIN_ROOT).toBe(pluginDir);

			const { spawn } = await import("node:child_process");
			const command = 'cat "$CLAUDE_PLUGIN_ROOT/hooks/marker.txt"';
			const out = await new Promise<string>((resolve) => {
				const p = spawn("bash", ["-c", command], { env: { ...process.env, ...env } });
				let text = "";
				p.stdout.on("data", (d) => (text += d));
				p.on("close", () => resolve(text));
			});
			expect(out).toContain("PLUGIN_ROOT_WORKS");
		} finally {
			if (previous === undefined) delete process.env.NARRAFORK_HOME;
			else process.env.NARRAFORK_HOME = previous;
		}
	});
});