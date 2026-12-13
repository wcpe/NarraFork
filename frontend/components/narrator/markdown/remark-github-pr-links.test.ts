import { describe, expect, test } from "bun:test";
import { isGithubPullMarker, parseGithubPullMarker } from "@shared/github-pr-link";
import type { Link, Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { remarkGithubPullLinks } from "./remark-github-pr-links";

function parse(source: string): Root {
	const processor = unified().use(remarkParse).use(remarkGfm).use(remarkGithubPullLinks);
	return processor.runSync(processor.parse(source)) as Root;
}

function links(node: Nodes): Link[] {
	if (node.type === "link") return [node];
	return "children" in node ? node.children.flatMap(links) : [];
}

describe("remark github pull links", () => {
	test("把 authored 的 PR 链接换成标记，文本内容不变", () => {
		const tree = parse("见 [这个 PR](https://github.com/acme/widget/pull/12) 。");
		const [link] = links(tree);

		expect(link).toBeDefined();
		expect(isGithubPullMarker(link?.url)).toBe(true);
		expect(parseGithubPullMarker(link?.url)).toMatchObject({ number: 12, owner: "acme" });
		expect(link?.children[0]).toMatchObject({ type: "text", value: "这个 PR" });
	});

	test("自动链接（裸地址）也会被识别", () => {
		const tree = parse("https://github.com/acme/widget/pull/34");
		const [link] = links(tree);

		expect(parseGithubPullMarker(link?.url)).toMatchObject({ number: 34 });
	});

	test("非 PR 的 GitHub 地址保持原样", () => {
		const tree = parse("[issue](https://github.com/acme/widget/issues/3)");
		const [link] = links(tree);

		expect(link?.url).toBe("https://github.com/acme/widget/issues/3");
	});

	test("行内代码与纯文本里的地址不会被猜成链接", () => {
		const tree = parse("`https://github.com/acme/widget/pull/56` 与 https://example.com/a");
		const found = links(tree);

		// 只有 example.com 那个是 autolink，代码片段不是链接节点。
		expect(found).toHaveLength(1);
		expect(found[0]?.url).toBe("https://example.com/a");
	});
});
