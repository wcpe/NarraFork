import type { GhRepo } from "./teams/team-gh";
import { type GhAccess, hostingOf, type ProjectHosting } from "./teams/team-hosting";

/** 一个工作目录对 GitHub 的全部认知：仓库标识、托管判定，以及 gh 能在这里做什么。 */
export interface WorkspaceGithub {
	/** 只有 origin 能解析成 GitHub 仓库时才非空。 */
	repo: GhRepo | null;
	/** origin 的托管判定（github / other / none / unknown / unsafe），用于给出可读的空状态。 */
	hosting: ProjectHosting;
	/** gh 对这个仓库的能力；非 GitHub 仓库时为 null。 */
	gh: GhAccess | null;
}

/**
 * 以工作目录（而不是项目）为入口解析 GitHub 仓库。
 *
 * 复用 teams 的托管解析与缓存，因此 worktree、子目录与 GitHub Enterprise 都会得到和 PR 合并
 * 流程一致的结论；区别只在于这里按 cwd 读 origin，不要求该目录属于某个 project。
 *
 * 从不抛出：origin 读不到会得到 `hosting.kind === "unknown"`，不安全的 origin 重定向会得到
 * `"unsafe"`，两者都由调用方翻译成界面上的说明。
 */
export async function resolveWorkspaceGithub(cwd: string): Promise<WorkspaceGithub> {
	const hosting = await hostingOf(cwd);
	if (hosting.kind !== "github") return { repo: null, hosting, gh: null };
	return {
		repo: { host: hosting.host, owner: hosting.owner, repo: hosting.repo },
		hosting,
		gh: hosting.gh ?? null,
	};
}
