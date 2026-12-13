import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhRepo } from "../team-gh";
import { ghPrListRepo } from "../team-gh";
import { type FakeGh, installFakeGh, usableGh } from "./fake-gh.fixture";

// 假 gh 是一个带 shebang 的可执行脚本，Windows 上无法直接运行（既有用例同样跳过）。
const posix = process.platform !== "win32";

const TARGET: GhRepo = { host: "github.com", owner: "acme", repo: "widget" };

describe.skipIf(!posix)("ghPrListRepo", () => {
	let temporary = "";
	let fake: FakeGh;

	beforeAll(async () => {
		temporary = await realpath(await mkdtemp(join(tmpdir(), "nf-team-gh-pulls-")));
		fake = await installFakeGh(temporary);
	});

	afterAll(async () => {
		fake.restore();
		await rm(temporary, { recursive: true, force: true });
	});

	beforeEach(async () => {
		fake.activate();
		await fake.clearCalls();
		await fake.setPlan(usableGh());
	});

	afterEach(() => {
		fake.restore();
	});

	/** 一条 gh `pr list` 的原始输出。 */
	function entry(overrides: Record<string, unknown> = {}) {
		return {
			number: 12,
			url: "https://github.com/acme/widget/pull/12",
			title: "Add the thing",
			state: "OPEN",
			isDraft: false,
			headRefName: "feature/thing",
			baseRefName: "main",
			author: { login: "octocat" },
			updatedAt: "2024-05-01T10:00:00Z",
			reviewDecision: null,
			statusCheckRollup: [],
			...overrides,
		};
	}

	async function listWith(entries: unknown[]) {
		await fake.setPlan({ ...usableGh(), "pr list": { stdout: JSON.stringify(entries) } });
	}

	test("把列表字段归一化，并带上作者与检查状态", async () => {
		await listWith([
			entry({
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }],
			}),
		]);

		const [row] = await ghPrListRepo(TARGET, { state: "open", limit: 10 });

		expect(row).toMatchObject({
			number: 12,
			url: "https://github.com/acme/widget/pull/12",
			title: "Add the thing",
			state: "OPEN",
			isDraft: false,
			headRefName: "feature/thing",
			baseRefName: "main",
			author: "octocat",
			checks: "success",
		});
	});

	test("argv 带上仓库、状态与上限", async () => {
		await listWith([]);

		await ghPrListRepo(TARGET, { state: "all", limit: 7 });

		const call = (await fake.calls()).at(-1);
		expect(call?.args).toContain("-R");
		expect(call?.args).toContain("github.com/acme/widget");
		expect(call?.args).toContain("--state=all");
		expect(call?.args).toContain("--limit=7");
		// 没有 head 就不该按分支过滤。
		expect(call?.args.some((arg) => arg.startsWith("--head="))).toBe(false);
	});

	test("上限被夹在 1..100", async () => {
		await listWith([]);

		await ghPrListRepo(TARGET, { state: "open", limit: 5000 });
		expect((await fake.calls()).at(-1)?.args).toContain("--limit=100");

		await ghPrListRepo(TARGET, { state: "open", limit: 0 });
		expect((await fake.calls()).at(-1)?.args).toContain("--limit=1");
	});

	test("给定 head 时只留该分支、且排除同名 fork 分支", async () => {
		await listWith([
			entry({ number: 1, headRefName: "topic", isCrossRepository: false }),
			entry({
				number: 2,
				url: "https://github.com/acme/widget/pull/2",
				headRefName: "topic",
				isCrossRepository: true,
			}),
			entry({ number: 3, url: "https://github.com/acme/widget/pull/3", headRefName: "other" }),
		]);

		const rows = await ghPrListRepo(TARGET, { state: "all", limit: 5, head: "topic" });

		expect(rows.map((row) => row.number)).toEqual([1]);
	});

	test("检查状态：任一失败即 failure，有未完成即 pending，无检查为 null", async () => {
		await listWith([
			entry({
				number: 1,
				statusCheckRollup: [
					{ status: "COMPLETED", conclusion: "SUCCESS" },
					{ status: "COMPLETED", conclusion: "FAILURE" },
				],
			}),
			entry({
				number: 2,
				url: "https://github.com/acme/widget/pull/2",
				statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
			}),
			entry({ number: 3, url: "https://github.com/acme/widget/pull/3", statusCheckRollup: [] }),
		]);

		const rows = await ghPrListRepo(TARGET, { state: "open", limit: 10 });

		expect(rows.map((row) => row.checks)).toEqual(["failure", "pending", null]);
	});

	test("作者缺失时是 null 而不是空字符串", async () => {
		await listWith([entry({ author: null })]);

		const [row] = await ghPrListRepo(TARGET, { state: "open", limit: 10 });

		expect(row?.author).toBeNull();
	});
});
