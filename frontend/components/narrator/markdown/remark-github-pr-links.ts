import { githubPullMarker, parseGithubPullUrl } from "@shared/github-pr-link";
import type { Parent, Root } from "mdast";

/**
 * 把显式写出的 GitHub PR 地址换成惰性标记。
 *
 * 只处理已经是 link / definition 的节点（authoring 写下的链接，以及 GFM autolink 得到的），
 * 与 `remarkLocalFileLinks` 同一条原则：绝不从纯文本里推断链接。文本内容保持原样。
 */
export function remarkGithubPullLinks() {
	return (tree: Root) => {
		const walk = (parent: Parent) => {
			for (const node of parent.children) {
				if (node.type === "link" || node.type === "definition") {
					const pull = parseGithubPullUrl(node.url);
					if (pull) node.url = githubPullMarker(pull);
					continue;
				}
				if ("children" in node) walk(node);
			}
		};
		walk(tree);
	};
}
