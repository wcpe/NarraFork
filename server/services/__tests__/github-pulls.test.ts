import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetGithubPulls, readGithubPulls } from "../github-pulls";
import { setGhProbeForTests, setHostingSourceForTests } from "../teams/team-hosting";
import { type FakeGh, installFakeGh, usableGh } from "../teams/__tests__/fake-gh.fixture";

// 假 gh 是带 shebang 的脚本，Windows 上无法直接运行（既有用例同样跳过）。
const posix = process.platform !== "win32";

/** 让 origin 固定在某个地址上，不碰真实 git。 */
function originIs(url: string | null) {
	setHostingSourceForTests(async () => url);
}

afterEach(() => {
	setHostingSourceForTests(null);
	setGhProbeForTests(null);
});

describe("readGithubPulls 的原因码", () => {
	test("没有 origin：no_origin", async () => {
		originIs(null);
		const result = await readGithubPulls({ cwd: "/no-origin", branch: "main", state: "open" });
		expect(result.reason).toBe("no_origin");
		expect(result.session).toEqual([]);
		expect(result.open).toEqual([]);
	});

	test("origin 不是 GitHub：not_github", async () => {
		originIs("https://gitlab.com/acme/widget.git");
		const result = await readGithubPulls({ cwd: "/other-host", branch: "main", state: "open" });
		expect(result.reason).toBe("not_github");
	});

	test("origin 读不出来：unknown_origin", async () => {
		setHostingSourceForTests(async () => {
			throw new Error("git failed");
		});
		const result = await readGithubPulls({ cwd: "/unreadable", branch: "main", state: "open" });
		expect(result.reason).toBe("unknown_origin");
	});

	test("gh 不可用的原因直接透出，且带上仓库身份", async () => {
		originIs("git@github.com:acme/widget.git");
		setGhProbeForTests(async () => ({ ok: false, reason: "gh_logged_out" }));

		const result = await readGithubPulls({ cwd: "/logged-out", branch: "main", state: "open" });

		expect(result.reason).toBe("gh_logged_out");
		expect(result.repo).toEqual({ host: "github.com", owner: "acme", repo: "widget" });
		expect(result.branch).toBe("main");
	});

	test("被仓库自身重定向的 origin：unsafe_origin", async () => {
		setHostingSourceForTests(async () => {
			const { UnsafeRemoteConfigError } = await import("../teams/team-git-write");
			throw new UnsafeRemoteConfigError("remote.origin.pushurl", "redirected");
		});
		const result = await readGithubPulls({ cwd: "/unsafe", branch: "main", state: "open" });
		expect(result.reason).toBe("unsafe_origin");
	});
});

describe("readGithubPulls 的缓存", () => {
	test("同一目录与分支在窗口内复用上一次的结果", async () => {
		originIs("https://gitlab.com/acme/widget.git");
		forgetGithubPulls("/cached");
		const first = await readGithubPulls({ cwd: "/cached", branch: "main", state: "open" });
		const second = await readGithubPulls({ cwd: "/cached", branch: "main", state: "open" });
		// 缓存命中时返回同一个对象副本内容（fetchedAt 也不会推进）。
		expect(second.fetchedAt).toBe(first.fetchedAt);
	});

	test("不同分支是两份缓存", async () => {
		originIs("https://gitlab.com/acme/widget.git");
		forgetGithubPulls("/cached-branch");
		const main = await readGithubPulls({ cwd: "/cached-branch", branch: "main", state: "open" });
		const dev = await readGithubPulls({ cwd: "/cached-branch", branch: "dev", state: "open" });
		expect(dev.branch).toBe("dev");
		expect(main.branch).toBe("main");
	});
});

describe.skipIf(!posix)("readGithubPulls 读取列表", () => {
	let temporary = "";
	let fake: FakeGh;

	beforeAll(async () => {
		temporary = await realpath(await mkdtemp(join(tmpdir(), "nf-github-pulls-")));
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
		originIs("git@github.com:acme/widget.git");
		setGhProbeForTests(async () => ({ ok: true, methods: ["merge"] }));
	});

	afterEach(() => {
		fake.restore();
		forgetGithubPulls(temporary);
	});

	test("分成「当前分支」与「仓库全部」两组", async () => {
		await fake.setPlan({
			...usableGh(),
			"pr list": {
				stdout: JSON.stringify([
					{
						number: 5,
						url: "https://github.com/acme/widget/pull/5",
						title: "On this branch",
						state: "OPEN",
						isDraft: false,
						headRefName: "feature/x",
						baseRefName: "main",
						author: { login: "octocat" },
						updatedAt: "2024-05-01T10:00:00Z",
						reviewDecision: null,
						statusCheckRollup: [],
					},
				]),
			},
		});

		const result = await readGithubPulls({
			cwd: temporary,
			branch: "feature/x",
			state: "open",
		});

		expect(result.reason).toBeUndefined();
		expect(result.session.map((row) => row.number)).toEqual([5]);
		expect(result.open.map((row) => row.number)).toEqual([5]);
		expect(result.repo).toEqual({ host: "github.com", owner: "acme", repo: "widget" });
	});
});
