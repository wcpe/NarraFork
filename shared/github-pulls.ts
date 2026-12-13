/**
 * GitHub pull request 的共享类型：服务端把 `gh` 的输出归一化后，前端侧边栏列表直接使用。
 *
 * 注意：这些字符串（标题、作者、分支名）全部来自 GitHub，渲染时必须按纯文本对待，
 * 不得进入 markdown 管线或 HTML 注入路径。
 */

/** 一次 PR 的检查汇总状态，由 `statusCheckRollup` 归并而来。 */
export type GithubPullChecksState = "success" | "pending" | "failure";

/** PR 的状态，与 `gh pr list --state` 的取值一致。 */
export type GithubPullState = "OPEN" | "CLOSED" | "MERGED";

/** 列表里的一行。 */
export interface GithubPullSummary {
	number: number;
	url: string;
	title: string;
	state: GithubPullState;
	isDraft: boolean;
	headRefName: string;
	baseRefName: string;
	/** 作者登录名；GitHub 未给出时为 null。 */
	author: string | null;
	/** ISO 8601 字符串，GitHub 原样给出。 */
	updatedAt: string;
	/** `REVIEW_REQUIRED` / `APPROVED` / `CHANGES_REQUESTED`，无评审要求时为 null。 */
	reviewDecision: string | null;
	/** 没有任何检查时为 null。 */
	checks: GithubPullChecksState | null;
}

/** 列表的筛选：open（默认）/ closed（含已合并）/ all。 */
export type GithubPullsFilter = "open" | "closed" | "all";

/**
 * 列表读不到的原因，直接决定界面上的说明文案。
 *
 * `no_origin` / `not_github` / `unknown_origin` / `unsafe_origin` 是 origin 本身的问题；
 * 其余五种来自 gh 的探测结果。
 */
export type GithubPullsUnavailableReason =
	| "no_origin"
	| "not_github"
	| "unknown_origin"
	| "unsafe_origin"
	| "gh_missing"
	| "gh_logged_out"
	| "gh_no_permission"
	| "gh_repo_archived"
	| "gh_unavailable";

/** 侧边栏一次读取的完整结果。`reason` 存在即表示没有可用数据。 */
export interface GithubPullsResponse {
	reason?: GithubPullsUnavailableReason;
	/** 这份列表是按哪个筛选值读的。 */
	state?: GithubPullsFilter;
	/** origin 指向的 GitHub 仓库；读不到时为 null。 */
	repo: { host: string; owner: string; repo: string } | null;
	/** 当前 workspace 的分支，前端用它判断「本会话相关」。 */
	branch: string;
	/** 当前分支上的 PR（任意状态，最新在前）。 */
	session: GithubPullSummary[];
	/** 仓库里处于 open 的 PR。 */
	open: GithubPullSummary[];
	/** 内容指纹：未变化时前端无需重渲染。 */
	revision: string;
	/** 读取时刻（毫秒）。 */
	fetchedAt: number;
}

/** 单个 PR 的详情（只读；不含评论，评论属于后续批次）。 */
export interface GithubPullDetail {
	number: number;
	url: string;
	title: string;
	/** PR 描述，纯文本渲染（来自 GitHub，不可信）。 */
	body: string;
	state: GithubPullState;
	isDraft: boolean;
	author: string | null;
	createdAt: string;
	updatedAt: string;
	headRefName: string;
	baseRefName: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	reviewDecision: string | null;
	/** CLEAN / DIRTY / BLOCKED / BEHIND / UNKNOWN 等，由 gh 原样给出。 */
	mergeable: string | null;
	mergedAt: string | null;
	labels: string[];
	/** 没有任何检查时为 null。 */
	checks: GithubPullChecksState | null;
}

/** 详情读不到的原因：与列表共用一套码，另外多一个「这个 PR 不存在」。 */
export type GithubPullDetailUnavailableReason = GithubPullsUnavailableReason | "pull_not_found";

/** 详情接口的返回：`reason` 存在即表示没有数据。 */
export interface GithubPullDetailResponse {
	reason?: GithubPullDetailUnavailableReason;
	pull?: GithubPullDetail;
	/** 内容指纹，前端据此判断是否需要重渲染。 */
	revision: string;
	fetchedAt: number;
}
