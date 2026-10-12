/**
 * git-untracked-policy 单元测试。
 *
 * 该模块只在"是否降级为不列举未跟踪文件"上做一次判断，但它同时承担两件容易出错的
 * 事：探测失败时必须保守地不降级、且**不写缓存**（否则一次临时错误会永久丢掉未跟踪
 * 文件列表）；判定结果必须按规范化路径缓存（否则每次 status 前都要多跑一次计数，正好
 * 抵消降级省下的开销）。
 *
 * 这里 mock `safeSpawn` 精确控制 git 的返回，逐个钉住上述分支；探测是否真的发生则用
 * mock 的调用次数来断言——"命中缓存"与"失败不缓存"都只能通过调用次数区分。
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { settings } from "../lib/settings";

interface SpawnOptions {
	cmd: string[];
	timeout?: number;
	maxOutputBytes?: number;
}

interface SpawnResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	stdoutTruncated?: boolean;
}

/** 每次探测的入参，用于断言命令形态与"是否又探测了一次"。 */
const calls: SpawnOptions[] = [];

function ok(stdout: string, stdoutTruncated = false): SpawnResult {
	return { stdout, stderr: "", exitCode: 0, stdoutTruncated };
}

/** 当前测试期望 git 返回什么；每个用例自行替换。 */
let respond: (options: SpawnOptions) => Promise<SpawnResult> = async () => ok("");

const safeSpawn = mock(async (options: SpawnOptions) => {
	calls.push(options);
	return respond(options);
});

// 先取真实模块，afterAll 时还原：同进程内其它测试文件不应拿到这个 mock。
const spawn = await import("../lib/spawn");
mock.module("../lib/spawn", () => ({ ...spawn, safeSpawn }));

const { resetUntrackedPolicyCacheForTest, shouldDegradeUntrackedFiles } = await import(
	"./git-untracked-policy"
);

/** preload 会恢复 settings 快照，这里仍显式还原，避免用例间互相影响。 */
const originalLimit = settings.workspace.gitStatusUntrackedFileLimit;

function setLimit(limit: number): void {
	settings.workspace.gitStatusUntrackedFileLimit = limit;
}

/** 生成 n 条 NUL 结尾的条目，形如真实 `git ls-files -z` 的输出。 */
function entries(count: number): string {
	return "src/file.txt\0".repeat(count);
}

beforeEach(() => {
	resetUntrackedPolicyCacheForTest();
	calls.length = 0;
	respond = async () => ok("");
	safeSpawn.mockClear();
});

afterEach(() => {
	settings.workspace.gitStatusUntrackedFileLimit = originalLimit;
	resetUntrackedPolicyCacheForTest();
});

afterAll(() => {
	mock.module("../lib/spawn", () => spawn);
});

describe("shouldDegradeUntrackedFiles", () => {
	test("阈值为 0、负数或缺失时直接返回 false，且完全不探测", async () => {
		respond = async () => ok(entries(50));
		for (const limit of [0, -3, undefined as unknown as number]) {
			setLimit(limit);
			expect(await shouldDegradeUntrackedFiles("/fixture/disabled")).toBe(false);
		}
		expect(safeSpawn).toHaveBeenCalledTimes(0);
	});

	test("条目数恰好等于阈值时不降级，且第二次调用命中缓存不再探测", async () => {
		setLimit(4);
		respond = async () => ok(entries(4));
		expect(await shouldDegradeUntrackedFiles("/fixture/boundary")).toBe(false);
		expect(await shouldDegradeUntrackedFiles("/fixture/boundary")).toBe(false);
		expect(safeSpawn).toHaveBeenCalledTimes(1);
	});

	test("条目数超过阈值时降级", async () => {
		setLimit(3);
		respond = async () => ok(entries(4));
		expect(await shouldDegradeUntrackedFiles("/fixture/large")).toBe(true);
		expect(safeSpawn).toHaveBeenCalledTimes(1);
	});

	test("输出被截断时条目再少也判为大仓库", async () => {
		setLimit(10_000);
		respond = async () => ok(entries(1), true);
		expect(await shouldDegradeUntrackedFiles("/fixture/truncated")).toBe(true);
	});

	test("exitCode 非 0 时返回 false，且失败不写缓存（下次重新探测并纠正）", async () => {
		setLimit(5);
		const results: SpawnResult[] = [
			{ stdout: "", stderr: "fatal: not a git repository", exitCode: 128 },
			ok(entries(6)),
		];
		respond = async () => results.shift() ?? ok("");
		expect(await shouldDegradeUntrackedFiles("/fixture/failing")).toBe(false);
		// 失败未被缓存：第二次真的重探测，并拿到正确的降级结论。
		expect(await shouldDegradeUntrackedFiles("/fixture/failing")).toBe(true);
		expect(safeSpawn).toHaveBeenCalledTimes(2);
	});

	test("safeSpawn 抛错时返回 false，不向调用方抛出", async () => {
		setLimit(5);
		respond = async () => {
			throw new Error("spawn failed");
		};
		expect(await shouldDegradeUntrackedFiles("/fixture/throwing")).toBe(false);
		expect(safeSpawn).toHaveBeenCalledTimes(1);
	});

	test("resetUntrackedPolicyCacheForTest 清空缓存后重新探测", async () => {
		setLimit(5);
		respond = async () => ok(entries(1));
		expect(await shouldDegradeUntrackedFiles("/fixture/reset")).toBe(false);
		resetUntrackedPolicyCacheForTest();
		expect(await shouldDegradeUntrackedFiles("/fixture/reset")).toBe(false);
		expect(safeSpawn).toHaveBeenCalledTimes(2);
	});

	test("缓存键按规范化路径：反斜杠、大小写与结尾斜杠视为同一工作区", async () => {
		setLimit(5);
		respond = async () => ok(entries(6));
		expect(await shouldDegradeUntrackedFiles("D:\\Work\\Repo\\")).toBe(true);
		expect(await shouldDegradeUntrackedFiles("d:/work/repo")).toBe(true);
		expect(safeSpawn).toHaveBeenCalledTimes(1);
	});

	test("缓存容量有界：插入大量互不相同的路径后，最早的一条已被淘汰并重新探测", async () => {
		setLimit(5);
		respond = async () => ok(entries(1));
		// 只断言"有界"这一性质，不写死内部容量常量：依次探入足够多的不同路径（全部
		// 未过期，故只能靠整体清空兜底），最早那条必须已被淘汰——否则缓存就是无界的。
		const first = "/fixture/evict/0";
		await shouldDegradeUntrackedFiles(first);
		for (let index = 1; index < 2000; index++) {
			await shouldDegradeUntrackedFiles(`/fixture/evict/${index}`);
		}
		const afterFill = safeSpawn.mock.calls.length;
		await shouldDegradeUntrackedFiles(first);
		expect(safeSpawn.mock.calls.length).toBe(afterFill + 1);
	});

	test("探测命令形态固定，并带超时与随阈值增长的输出上限", async () => {
		setLimit(1000);
		respond = async () => ok(entries(1));
		await shouldDegradeUntrackedFiles("/fixture/command-small");
		setLimit(10_000);
		await shouldDegradeUntrackedFiles("/fixture/command-large");

		const [small, large] = calls;
		expect(small?.cmd).toEqual([
			"git",
			"--no-optional-locks",
			"-C",
			"/fixture/command-small",
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
		]);
		expect(small?.timeout).toBe(20_000);
		// 输出上限必须存在（否则计数就会变成无界读取），且随阈值放大。
		expect(small?.maxOutputBytes).toBeGreaterThan(0);
		expect(large?.maxOutputBytes).toBeGreaterThan(small?.maxOutputBytes ?? 0);
	});
});
