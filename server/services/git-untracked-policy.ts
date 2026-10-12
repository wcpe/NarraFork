import { settings } from "../lib/settings";
import { safeSpawn } from "../lib/spawn";
import { logger } from "../lib/logger";

/**
 * 大仓库的未跟踪文件列举降级策略。
 *
 * `git status --porcelain -uall` 会把未跟踪目录展开成每个文件一行，这需要遍历整棵
 * 工作树。在数万文件的仓库（实测 1.6 万文件、位于虚拟磁盘）上，单次就要数秒到数十秒，
 * 是界面切换卡顿与 safeSpawn 硬超时的主要来源。
 *
 * 这里只做"是否降级"的判断：超过 `chapters.gitStatusUntrackedFileLimit` 的仓库改用
 * `-uno`（不逐个列出未跟踪文件）。**整树快照捕获不受影响**——它走 `git add -A`，
 * 与 status 的未跟踪列举无关，因此回退边界仍然精确。
 *
 * 判断本身也要避免重活：用 `git ls-files` 计数时设置输出上限，一旦被截断就直接判定
 * 为"大仓库"，不再精确统计。结果按规范化路径缓存，避免每次 status 前都跑一次计数。
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;
/** 每条路径名按较长值预留字节，用于把"文件数阈值"折算成输出字节上限。 */
const BYTES_PER_PATH = 128;

const cache = new Map<string, { until: number; value: boolean }>();

function normalizeCacheKey(worktreePath: string): string {
	return worktreePath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 统计 NUL 分隔条数；仅在输出未被截断时调用（有界）。 */
function countNulEntries(stdout: string): number {
	if (!stdout) return 0;
	let count = 0;
	let index = stdout.indexOf("\0");
	while (index !== -1) {
		count++;
		index = stdout.indexOf("\0", index + 1);
	}
	return count;
}

/**
 * 该工作区是否应降级为不列举未跟踪文件。
 *
 * 返回 `false` 表示继续使用 `-uall`：阈值被设为 0、git 探测失败、或仓库确实很小。
 * 探测失败时保守选择"不降级"，避免因为一次临时错误永久丢掉了未跟踪文件列表。
 */
export async function shouldDegradeUntrackedFiles(worktreePath: string): Promise<boolean> {
	const limit = settings.workspace.gitStatusUntrackedFileLimit;
	if (!limit || limit <= 0) return false;

	const key = normalizeCacheKey(worktreePath);
	const now = Date.now();
	const cached = cache.get(key);
	if (cached && cached.until > now) return cached.value;

	// `--cached --others --exclude-standard` 覆盖跟踪文件与未忽略的未跟踪文件，
	// 正是 `-uall` 需要遍历的集合；被忽略的文件（如 node_modules）不计入。
	const byteCap = Math.max(limit + 1, 1024) * BYTES_PER_PATH;
	const result = await safeSpawn({
		cmd: ["git", "--no-optional-locks", "-C", worktreePath, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		timeout: 20_000,
		maxOutputBytes: byteCap,
	}).catch(() => null);

	if (!result || result.exitCode !== 0) {
		// 探测失败：不写入缓存，下次重试；本次按未超限处理。
		return false;
	}

	const sizable =
		result.stdoutTruncated === true || countNulEntries(result.stdout) > limit;

	cache.set(key, { until: now + CACHE_TTL_MS, value: sizable });
	if (cache.size > CACHE_MAX_ENTRIES) {
		for (const [entryKey, entry] of cache) {
			if (entry.until <= now) cache.delete(entryKey);
		}
		// 仍然超限则清空——缓存只是加速，重建成本可控。
		if (cache.size > CACHE_MAX_ENTRIES) cache.clear();
	}
	if (sizable) {
		logger.debug("Git status untracked listing degraded for large repository", {
			worktreePath,
			limit,
		});
	}
	return sizable;
}

/** 测试用：清空缓存。 */
export function resetUntrackedPolicyCacheForTest(): void {
	cache.clear();
}
