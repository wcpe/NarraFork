import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { detectRootSearch, extractRootSearchTargets } from "./root-search-guard";

describe("detectRootSearch", () => {
	test("放行普通子目录", () => {
		expect(detectRootSearch(resolve("/projects/narrafork/src"))).toBeNull();
	});

	test("拦截文件系统根", () => {
		const violation = detectRootSearch(resolve("/"));
		expect(violation).not.toBeNull();
		expect(violation?.reason).toContain("根");
	});

	test("白名单前缀放行根目录", () => {
		const root = resolve("/");
		expect(detectRootSearch(root, [root])).toBeNull();
	});

	test("白名单按路径前缀匹配，不误伤同名前缀", () => {
		const allowed = resolve("/data/big");
		// 精确子路径放行
		expect(detectRootSearch(resolve("/data/big/sub"), [allowed])).toBeNull();
		// 仅前缀相同但不是子目录，不应放行（这里根目录本来就被拦）
		expect(detectRootSearch(resolve("/"), [allowed])).not.toBeNull();
	});
});

describe("extractRootSearchTargets", () => {
	const cwd = resolve("/projects/narrafork");

	test("不误伤非递归 grep", () => {
		expect(extractRootSearchTargets("grep foo file.txt", cwd)).toEqual([]);
	});

	test("不误伤带省略起点的 find（默认 .）", () => {
		expect(extractRootSearchTargets("find -name '*.ts'", cwd)).toEqual([]);
	});

	test("不误伤相对 cwd 的 find", () => {
		expect(extractRootSearchTargets("find ./src -name '*.ts'", cwd)).toEqual([]);
	});

	test("拦截从文件系统根起的 find", () => {
		const violations = extractRootSearchTargets("find / -name '*.log'", cwd);
		expect(violations.length).toBe(1);
	});

	test("拦截从根起的递归 grep", () => {
		const violations = extractRootSearchTargets("grep -rn foo /", cwd);
		expect(violations.length).toBe(1);
	});

	test("管道与逻辑运算符分段后逐段检查", () => {
		const violations = extractRootSearchTargets("echo hi && find / -name x | head", cwd);
		expect(violations.length).toBe(1);
	});

	test("白名单路径不报违规", () => {
		const root = resolve("/");
		expect(extractRootSearchTargets("find / -name '*.log'", cwd, [root])).toEqual([]);
	});
});
