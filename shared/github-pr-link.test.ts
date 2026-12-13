import { describe, expect, test } from "bun:test";
import {
	githubPullMarker,
	githubPullUrl,
	isGithubPullMarker,
	isSameGithubRepo,
	parseGithubPullMarker,
	parseGithubPullUrl,
} from "./github-pr-link";

describe("parseGithubPullUrl", () => {
	test("解析 github.com 的 PR 地址", () => {
		expect(parseGithubPullUrl("https://github.com/acme/widget/pull/12")).toEqual({
			host: "github.com",
			owner: "acme",
			repo: "widget",
			number: 12,
			url: "https://github.com/acme/widget/pull/12",
		});
	});

	test("接受尾部斜杠、查询串与片段，并规范化掉它们", () => {
		expect(
			parseGithubPullUrl("https://github.com/acme/widget/pull/7/?diff=split#issuecomment-1")?.url,
		).toBe("https://github.com/acme/widget/pull/7");
	});

	test("接受 GitHub Enterprise 的 host（大小写归一到小写）", () => {
		expect(parseGithubPullUrl("https://GitHub.Acme.Internal/acme/widget/pull/3")).toMatchObject({
			host: "github.acme.internal",
			owner: "acme",
			repo: "widget",
			number: 3,
		});
	});

	test("不是 PR 的地址一律不认", () => {
		for (const url of [
			"https://github.com/acme/widget/issues/12",
			"https://github.com/acme/widget/pulls/12",
			"https://github.com/acme/widget/pull/abc",
			"https://github.com/acme/widget/pull/0",
			"https://github.com/acme/widget",
			"https://github.com/acme/widget/pull/12/files",
			"mailto:dev@example.com",
			"javascript:alert(1)",
			"ftp://github.com/acme/widget/pull/12",
			"not a url",
			"",
		]) {
			expect(parseGithubPullUrl(url)).toBeNull();
		}
	});

	test("拒绝控制字符与超长输入", () => {
		expect(parseGithubPullUrl("https://github.com/acme/widget/pull/12\u202e")).toBeNull();
		expect(
			parseGithubPullUrl(`https://github.com/acme/widget/pull/12?x=${"a".repeat(4000)}`),
		).toBeNull();
	});
});

describe("标记的往返", () => {
	test("身份经标记往返后不变", () => {
		const ref = parseGithubPullUrl("https://github.com/acme/widget/pull/42");
		expect(ref).not.toBeNull();
		const href = githubPullMarker(ref as NonNullable<typeof ref>);

		expect(isGithubPullMarker(href)).toBe(true);
		expect(parseGithubPullMarker(href)).toEqual(ref);
	});

	test("损坏的标记解析为 null", () => {
		expect(isGithubPullMarker("#nf-github-pull=%E0%A4%A")).toBe(true);
		expect(parseGithubPullMarker("#nf-github-pull=%E0%A4%A")).toBeNull();
		expect(parseGithubPullMarker("#nf-github-pull=")).toBeNull();
		expect(parseGithubPullMarker("#nf-local-file=x")).toBeNull();
		expect(parseGithubPullMarker(null)).toBeNull();
	});

	test("标记里的字段仍要过一遍校验", () => {
		const forged = `#nf-github-pull=${encodeURIComponent(JSON.stringify(["github.com", "a", "b", 0]))}`;
		expect(parseGithubPullMarker(forged)).toBeNull();
	});
});

describe("githubPullUrl", () => {
	test("由身份重建规范地址", () => {
		expect(githubPullUrl({ host: "github.com", owner: "a", repo: "b", number: 1 })).toBe(
			"https://github.com/a/b/pull/1",
		);
	});
});

describe("isSameGithubRepo", () => {
	test("host 与 owner/repo 都不区分大小写", () => {
		expect(
			isSameGithubRepo(
				{ host: "github.com", owner: "Acme", repo: "Widget" },
				{ host: "GitHub.com", owner: "acme", repo: "widget" },
			),
		).toBe(true);
	});

	test("不同仓库或缺失时为 false", () => {
		expect(
			isSameGithubRepo(
				{ host: "github.com", owner: "acme", repo: "widget" },
				{ host: "github.com", owner: "acme", repo: "other" },
			),
		).toBe(false);
		expect(isSameGithubRepo(null, { host: "github.com", owner: "a", repo: "b" })).toBe(false);
		expect(isSameGithubRepo(undefined, undefined)).toBe(false);
	});
});
