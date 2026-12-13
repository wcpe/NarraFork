/**
 * 消息正文里显式写出的 GitHub PR 链接的解析与标记化。
 *
 * 与 `markdown-file-path.ts` 同一套做法：recognize 只发生在既有的 link 节点上（authoring
 * 或 autolink 得到的），不从纯文本里猜链接；解析结果先变成惰性标记，再由 MarkdownLink 决定
 * 是打开侧边栏还是照常外链。
 *
 * 不校验 host 是否就是当前仓库：GitHub Enterprise 的 host 无法在这里判定，是否属于当前工作
 * 区由调用方用 host/owner/repo 比较得出。
 */

/** 惰性标记前缀：与文件链接标记同一命名空间风格，绝不会是真实可导航的地址。 */
const MARKER_PREFIX = "#nf-github-pull=";
/** 原始链接允许的最大长度，防止异常输入带来的解析开销。 */
const MAX_URL_CHARS = 2048;
/** 百分号编码最多三倍长度的 UTF-8 字节，先按长度设界再解码。 */
const MAX_ENCODED_CHARS = MAX_URL_CHARS * 3;
/** 控制字符与方向控制符不接受：它们会在界面上伪装成别的地址。 */
const CONTROLS = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
/** `/owner/repo/pull/<number>` —— GitHub 与其 Enterprise 的共同形状。 */
const PULL_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,10})\/?$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,62})(?:\.[a-z0-9](?:[a-z0-9-]{0,62}))*$/;
const OWNER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}$/;

/** 一个 GitHub pull request 的身份。 */
export interface GithubPullRef {
	host: string;
	owner: string;
	repo: string;
	number: number;
	/** 规范化的网页地址（不带查询串与片段）。 */
	url: string;
}

/** 由身份重建规范地址。 */
export function githubPullUrl(ref: Pick<GithubPullRef, "host" | "owner" | "repo" | "number">): string {
	return `https://${ref.host}/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

/** 解析一个 GitHub PR 地址；不是 PR 地址时返回 null。 */
export function parseGithubPullUrl(value: string): GithubPullRef | null {
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_URL_CHARS || CONTROLS.test(trimmed)) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const host = parsed.hostname.toLowerCase();
	if (!HOST.test(host)) return null;
	const match = PULL_PATH.exec(parsed.pathname);
	if (!match) return null;
	const owner = match[1] ?? "";
	const repo = match[2] ?? "";
	if (!OWNER.test(owner) || !REPO.test(repo)) return null;
	const number = Number(match[3]);
	if (!Number.isSafeInteger(number) || number <= 0) return null;
	return { host, owner, repo, number, url: githubPullUrl({ host, owner, repo, number }) };
}

/** 把一个 PR 身份变成惰性标记。 */
export function githubPullMarker(ref: GithubPullRef): string {
	return `${MARKER_PREFIX}${encodeURIComponent(JSON.stringify([ref.host, ref.owner, ref.repo, ref.number]))}`;
}

/** 是否是 PR 惰性标记。 */
export function isGithubPullMarker(href: string | null | undefined): boolean {
	return typeof href === "string" && href.startsWith(MARKER_PREFIX);
}

/** 解析惰性标记；标记损坏时返回 null（调用方据此退回普通文本）。 */
export function parseGithubPullMarker(href: string | null | undefined): GithubPullRef | null {
	if (!isGithubPullMarker(href)) return null;
	const encoded = (href as string).slice(MARKER_PREFIX.length);
	if (encoded.length > MAX_ENCODED_CHARS) return null;
	let decoded: unknown;
	try {
		decoded = JSON.parse(decodeURIComponent(encoded));
	} catch {
		return null;
	}
	if (!Array.isArray(decoded) || decoded.length !== 4) return null;
	const [host, owner, repo, number] = decoded;
	if (typeof host !== "string" || typeof owner !== "string" || typeof repo !== "string") return null;
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
	if (!HOST.test(host) || !OWNER.test(owner) || !REPO.test(repo)) return null;
	return { host, owner, repo, number, url: githubPullUrl({ host, owner, repo, number }) };
}

/** 两个身份是否指向同一个仓库（host 与 owner/repo 都不区分大小写）。 */
export function isSameGithubRepo(
	a: { host: string; owner: string; repo: string } | null | undefined,
	b: { host: string; owner: string; repo: string } | null | undefined,
): boolean {
	if (!a || !b) return false;
	return (
		a.host.toLowerCase() === b.host.toLowerCase() &&
		a.owner.toLowerCase() === b.owner.toLowerCase() &&
		a.repo.toLowerCase() === b.repo.toLowerCase()
	);
}
