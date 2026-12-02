/**
 * 外置插件清单缓存的正确性。
 *
 * 缓存的目的不是"少读几次"，而是把同步 IO 从请求路径上拿掉；
 * 因此这里两条都要验：命中要真的省掉重复读取，
 * 目录内容变化时必须失效——返回旧版本比慢更糟。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearForeignPluginCache, readForeignPlugin } from "../plugin-foreign-adapter";

let dir: string;

function writeManifest(root: string, version: string, name = "demo") {
	mkdirSync(join(root, ".claude-plugin"), { recursive: true });
	writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nf-manifest-cache-"));
	clearForeignPluginCache();
});

afterEach(() => {
	clearForeignPluginCache();
	rmSync(dir, { recursive: true, force: true });
});

describe("readForeignPlugin 缓存", () => {
	test("重复读取返回同一份结果", () => {
		writeManifest(dir, "1.0.0");
		const first = readForeignPlugin(dir);
		const second = readForeignPlugin(dir);
		expect(first?.version).toBe("1.0.0");
		// 命中缓存返回共享引用，调用方只读；这里顺带确认没有重新构造。
		expect(second).toBe(first);
	});

	test("清单里的版本变化后必须拿到新版本", () => {
		writeManifest(dir, "1.0.0");
		expect(readForeignPlugin(dir)?.version).toBe("1.0.0");

		// 改写 plugin.json：父目录 mtime 不变，只有文件本身变。
		writeManifest(dir, "2.0.0");
		expect(readForeignPlugin(dir)?.version).toBe("2.0.0");
	});

	test("清单被删除后不再返回旧的兼容结果", () => {
		writeManifest(dir, "1.0.0");
		expect(readForeignPlugin(dir)?.version).toBe("1.0.0");

		rmSync(join(dir, ".claude-plugin"), { recursive: true, force: true });
		// 没有清单也没有约定目录 → 不再认作插件。
		expect(readForeignPlugin(dir)).toBeNull();
	});

	test("新增 skills 目录后计数随之变化", () => {
		writeManifest(dir, "1.0.0");
		expect(readForeignPlugin(dir)?.contributions.skills).toHaveLength(0);

		const skillDir = join(dir, "skills", "alpha");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: alpha\n---\n内容\n");
		expect(readForeignPlugin(dir)?.contributions.skills).toHaveLength(1);
	});

	test("clearForeignPluginCache 强制重新读取", () => {
		writeManifest(dir, "1.0.0");
		const first = readForeignPlugin(dir);
		clearForeignPluginCache();
		const second = readForeignPlugin(dir);
		expect(second?.version).toBe(first?.version);
		// 重新构造，不再是同一个对象。
		expect(second).not.toBe(first);
	});
});