import type {
	GithubPullDetailResponse,
	GithubPullSummary,
	GithubPullsFilter,
	GithubPullsResponse,
	GithubPullsUnavailableReason,
} from "@shared/github-pulls";
import { resolveWorkspaceGithub } from "./github-workspace";
import { GhError, type GhRepo, ghPrDetail, ghPrListRepo } from "./teams/team-gh";

/**
 * 列表/详情的缓存时长。
 *
 * 冷启动真正贵的是 Git 工作区发现（本机实测 3–6 秒，偶发 17 秒），gh 本身只要 1–2 秒，
 * 所以宁可让数据多留一会儿，也远好过每次打开都重付一遍发现成本。PR 状态不需要秒级
 * 新鲜度，界面上的「刷新」按钮以 `fresh=1` 强制跳过缓存。
 */
const CACHE_TTL_MS = 5 * 60_000;
/** 同时最多缓存多少个工作区的列表。 */
const CACHE_MAX = 64;
/** 「本会话相关」只看当前分支最近的几个 PR。 */
const SESSION_LIMIT = 5;
/** 列表筛选时一次取多少条。 */
const OPEN_LIMIT = 50;

interface Entry {
	value: GithubPullsResponse;
	at: number;
}

interface DetailEntry {
	value: GithubPullDetailResponse;
	at: number;
}

const entries = new Map<string, Entry>();
const details = new Map<string, DetailEntry>();
/** 同一份数据的并发读取共用一次 gh：面板挂载与聚焦常常同时打进来。 */
const inFlight = new Map<string, Promise<unknown>>();

/** 同一个 key 只跑一次 `run`，其余调用者等同一个结果。 */
function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
	const running = inFlight.get(key);
	if (running) return running as Promise<T>;
	const started = run().finally(() => inFlight.delete(key));
	inFlight.set(key, started);
	return started;
}

/** 缓存的键：同一个工作目录下，分支与筛选值都会改变结果。 */
const cacheKey = (cwd: string, branch: string, state: GithubPullsFilter) =>
	`${cwd}\u0000${branch}\u0000${state}`;

/** 内容指纹：仓库与两个列表决定界面，时间戳不参与。 */
function revisionOf(
	repo: GithubPullsResponse["repo"],
	session: GithubPullSummary[],
	open: GithubPullSummary[],
): string {
	return Bun.hash(JSON.stringify([repo, session, open])).toString(36);
}

function emptyResponse(
	reason: GithubPullsUnavailableReason,
	branch: string,
	repo: GithubPullsResponse["repo"] = null,
): GithubPullsResponse {
	return {
		reason,
		repo,
		branch,
		session: [],
		open: [],
		revision: revisionOf(repo, [], []),
		fetchedAt: Date.now(),
	};
}

function store(key: string, value: GithubPullsResponse): GithubPullsResponse {
	entries.delete(key);
	entries.set(key, { value, at: Date.now() });
	while (entries.size > CACHE_MAX) {
		const oldest = entries.keys().next().value;
		if (oldest === undefined) break;
		entries.delete(oldest);
	}
	return value;
}

/** 读一个工作区的 PR 列表；`fresh` 跳过缓存。从不抛出，读不到的原因放在 `reason`。 */
export async function readGithubPulls(input: {
	cwd: string;
	branch: string;
	state: GithubPullsFilter;
	fresh?: boolean;
	signal?: AbortSignal;
}): Promise<GithubPullsResponse> {
	const key = cacheKey(input.cwd, input.branch, input.state);
	if (!input.fresh) {
		const cached = entries.get(key);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
	}
	// 并发读取（挂载 + 聚焦 + 切换筛选）共用一次 gh 进程。
	return singleFlight(`list:${key}`, () => readGithubPullsUncached(input, key));
}

async function readGithubPullsUncached(
	input: {
		cwd: string;
		branch: string;
		state: GithubPullsFilter;
		signal?: AbortSignal;
	},
	key: string,
): Promise<GithubPullsResponse> {
	const workspace = await resolveWorkspaceGithub(input.cwd);
	if (!workspace.repo) {
		return store(key, emptyResponse(reasonOfHosting(workspace), input.branch));
	}

	const repo = workspace.repo;
	const repoIdentity = { host: repo.host, owner: repo.owner, repo: repo.repo };
	if (workspace.gh && !workspace.gh.ok) {
		return store(key, emptyResponse(workspace.gh.reason, input.branch, repoIdentity));
	}

	try {
		const [session, open] = await Promise.all([
			input.branch
				? ghPrListRepo(repo, { state: "all", limit: SESSION_LIMIT, head: input.branch }, input.signal)
				: Promise.resolve([]),
			ghPrListRepo(repo, { state: input.state, limit: OPEN_LIMIT }, input.signal),
		]);
		const response: GithubPullsResponse = {
			reason: undefined,
			state: input.state,
			repo: repoIdentity,
			branch: input.branch,
			session,
			open,
			revision: revisionOf(repoIdentity, session, open),
			fetchedAt: Date.now(),
		};
		store(key, response);
		// 顺手预热另外两个筛选：用户切筛选时基本已经是热的。
		prewarmFilters(input.cwd, input.branch, repo, repoIdentity, input.state);
		return response;
	} catch (error) {
		// gh 的失败不缓存成数据：下一次请求应当重新尝试。
		if (error instanceof GhError && error.kind === "missing") {
			return emptyResponse("gh_missing", input.branch, repoIdentity);
		}
		loggerForPullRead(error);
		return emptyResponse("gh_unavailable", input.branch, repoIdentity);
	}
}

/** 单个 PR 的详情；`fresh` 跳过缓存。从不抛出。 */
export async function readGithubPullDetail(input: {
	cwd: string;
	number: number;
	fresh?: boolean;
	signal?: AbortSignal;
}): Promise<GithubPullDetailResponse> {
	const key = `pull\u0000${input.cwd}\u0000${input.number}`;
	if (!input.fresh) {
		const cached = details.get(key);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
	}
	return singleFlight(`detail:${key}`, () => readGithubPullDetailUncached(input, key));
}

async function readGithubPullDetailUncached(
	input: { cwd: string; number: number; signal?: AbortSignal },
	key: string,
): Promise<GithubPullDetailResponse> {
	const workspace = await resolveWorkspaceGithub(input.cwd);
	if (!workspace.repo) {
		return storeDetail(key, { reason: reasonOfHosting(workspace), revision: "0", fetchedAt: Date.now() });
	}
	if (workspace.gh && !workspace.gh.ok) {
		return storeDetail(key, { reason: workspace.gh.reason, revision: "0", fetchedAt: Date.now() });
	}

	try {
		const pull = await ghPrDetail(workspace.repo, input.number, input.signal);
		return storeDetail(key, {
			pull,
			revision: Bun.hash(JSON.stringify(pull)).toString(36),
			fetchedAt: Date.now(),
		});
	} catch (error) {
		if (error instanceof GhError) {
			if (error.kind === "missing") {
				return { reason: "gh_missing", revision: "0", fetchedAt: Date.now() };
			}
			// gh 对不存在的编号会以 failed 退出并抱怨找不到该 PR。
			if (/could not resolve to a pull ?request|no pull requests found/i.test(error.message)) {
				return { reason: "pull_not_found", revision: "0", fetchedAt: Date.now() };
			}
		}
		loggerForPullRead(error);
		return { reason: "gh_unavailable", revision: "0", fetchedAt: Date.now() };
	}
}

/** origin 本身的问题映射成原因码。 */
function reasonOfHosting(workspace: {
	hosting: { kind: "github" | "other" | "none" | "unknown" | "unsafe" };
}): GithubPullsUnavailableReason {
	switch (workspace.hosting.kind) {
		case "none":
			return "no_origin";
		case "other":
			return "not_github";
		case "unsafe":
			return "unsafe_origin";
		default:
			return "unknown_origin";
	}
}

function storeDetail(key: string, value: GithubPullDetailResponse): GithubPullDetailResponse {
	details.delete(key);
	// 没读到内容不缓存：下一次请求应当重新尝试。
	if (!value.reason) details.set(key, { value, at: Date.now() });
	while (details.size > CACHE_MAX) {
		const oldest = details.keys().next().value;
		if (oldest === undefined) break;
		details.delete(oldest);
	}
	return value;
}

/** 只记一行：gh 的失败原因已经由 reason 码表达了。 */
function loggerForPullRead(error: unknown): void {
	console.debug("[pulls] gh 读取失败", error instanceof Error ? error.message : String(error));
}

/**
 * 后台把另外两个筛选的列表也读进缓存。
 *
 * 刻意不 await、不传 signal、吞掉一切错误：这是纯预热，失败了下次真正请求再读即可。
 * 冷启动成本主要在 Git 工作区发现，预热之后「打开面板 → 切三种筛选」只付一次。
 */
function prewarmFilters(
	cwd: string,
	branch: string,
	repo: GhRepo,
	repoIdentity: { host: string; owner: string; repo: string },
	current: GithubPullsFilter,
): void {
	for (const state of ["open", "closed", "all"] as const) {
		if (state === current) continue;
		const key = cacheKey(cwd, branch, state);
		const cached = entries.get(key);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) continue;
		void singleFlight(`list:${key}`, async () => {
			try {
				const [session, list] = await Promise.all([
					branch
						? ghPrListRepo(repo, { state: "all", limit: SESSION_LIMIT, head: branch })
						: Promise.resolve([]),
					ghPrListRepo(repo, { state, limit: OPEN_LIMIT }),
				]);
				store(key, {
					reason: undefined,
					state,
					repo: repoIdentity,
					branch,
					session,
					open: list,
					revision: revisionOf(repoIdentity, session, list),
					fetchedAt: Date.now(),
				});
			} catch {
				// 预热失败不留痕迹：cacheKey 未写入，下次真实请求会重试。
			}
		});
	}
}

/** 忘记一个工作区的缓存（该目录的 origin 或分支可能变了）。 */
export function forgetGithubPulls(cwd: string): void {
	for (const key of [...entries.keys()]) {
		if (key.startsWith(`${cwd}\u0000`)) entries.delete(key);
	}
	for (const key of [...details.keys()]) {
		if (key.startsWith(`pull\u0000${cwd}\u0000`)) details.delete(key);
	}
}
