import type { GithubPullRef } from "@shared/github-pr-link";
import type { CSSProperties, ReactNode } from "react";
import { usePullOpener } from "./pull-opener";

/**
 * 消息里被识别出的 GitHub PR 链接。
 *
 * 有 opener 时（桌面 dock 面板、移动端抽屉）就地打开这个 PR 的详情页，否则（脱离 dock 的
 * 画布面板）保持普通外链。修饰键点击与中键始终交给浏览器，可以照常用新标签页打开 GitHub。
 */
export function GithubPullLink({
	pull,
	className,
	style,
	title,
	children,
}: {
	pull: GithubPullRef;
	className?: string;
	style?: CSSProperties;
	title?: string;
	children: ReactNode;
}) {
	const openPull = usePullOpener();

	if (!openPull) {
		return (
			<a
				href={pull.url}
				className={className}
				style={style}
				title={title}
				target="_blank"
				rel="noopener noreferrer"
			>
				{children}
			</a>
		);
	}

	return (
		<a
			href={pull.url}
			className={className}
			style={style}
			title={title}
			data-github-pull-link=""
			onClick={(event) => {
				// 只接管不带修饰键的左键单击：其他组合一律让浏览器自己处理。
				if (
					event.defaultPrevented ||
					event.button !== 0 ||
					event.metaKey ||
					event.ctrlKey ||
					event.shiftKey ||
					event.altKey
				)
					return;
				event.preventDefault();
				event.stopPropagation();
				openPull(pull.number);
			}}
		>
			{children}
		</a>
	);
}
