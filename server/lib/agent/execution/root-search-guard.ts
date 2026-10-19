/**
 * 根目录大面积搜索的拦截判定。
 *
 * `find` / `grep -r` 从盘符根、家目录或整棵仓库树起遍历时，代价随文件数线性上升，
 * 实测能把机器拖到卡死（Node/Bun 进程占用暴涨）。这里把"这算不算大面积"做成一个
 * 纯函数，供 Grep / Glob / Bash 三个入口共用——三处各写一份判定必然漂移，而漂移
 * 的表现是"某个工具还能绕过"。
 *
 * 判定只看**起点**，不看命令细节：从根级目录开始就算越界，是否真的遍历了整棵树
 * 由各工具自己的上限兜底。这样规则可解释，也不会因为正则/通配符写法不同而漏判。
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

/** 起点是"根级"的判定结果；`null` 表示放行。 */
export interface RootSearchViolation {
	/** 触发拦截的绝对路径。 */
	path: string;
	/** 面向用户的简短原因。 */
	reason: string;
}

/**
 * 判断一个搜索起点是否属于"根目录大面积搜索"。
 *
 * @param target 绝对路径（已按后端语法解析过）。
 * @param allowedPrefixes 用户显式放行的前缀（绝对路径）。
 * @returns 越界时返回违规描述，放行时返回 null。
 *
 * 放行条件（任一成立即放行）：
 * - 起点在 `allowedPrefixes` 中某个前缀之下；
 * - 起点不是盘符根 / 文件系统根 / 家目录本身，且不在其**直接**子目录的上一层
 *   （即起点至少有一定的具体性）。
 *
 * 注意这里刻意**不**判断工作区根：工作区根是绝大多数正常搜索的起点，拦它会把
 * 日常检索全废掉。真正危险的是"整盘"级别，所以只拦盘符根/家目录/文件系统根。
 */
export function detectRootSearch(
	target: string,
	allowedPrefixes: readonly string[] = [],
): RootSearchViolation | null {
	if (!target) return null;
	const resolved = resolve(target);

	for (const prefix of allowedPrefixes) {
		if (!prefix) continue;
		const normalizedPrefix = resolve(prefix);
		if (
			resolved === normalizedPrefix ||
			resolved.startsWith(
				normalizedPrefix.endsWith(sep) ? normalizedPrefix : normalizedPrefix + sep,
			)
		) {
			return null;
		}
	}

	// 盘符根（Windows: `C:\`）与文件系统根（POSIX: `/`）本身就是整盘搜索的起点。
	const parent = resolve(resolved, "..");
	if (parent === resolved) {
		return { path: resolved, reason: "起点是文件系统/盘符根，会遍历整盘" };
	}

	// 家目录与其直接父目录：`~` 下通常挂着大量与本项目无关的内容。
	const home = process.env.HOME || process.env.USERPROFILE;
	if (home) {
		const normalizedHome = resolve(home);
		if (resolved === normalizedHome) {
			return { path: resolved, reason: "起点是家目录，会遍历用户全部文件" };
		}
		// 直接上级是家目录、且自身只是一个普通目录时仍算边界情况，但不再扩展拦截范围：
		// 用户经常在 `~/projects` 这类目录里工作，拦掉它弊大于利。
	}

	return null;
}

/**
 * 从一条 shell 命令里找出所有 `find` / `grep -r` 风格的搜索起点。
 *
 * 只做**保守**识别：拿不准就不上报，避免把普通的 `grep foo file.txt` 也拦掉。
 * 目标是拦住"从根开始扫"这类会真正拖垮机器的情况，而不是做 shell 解析器。
 */
export function extractRootSearchTargets(
	command: string,
	cwd: string,
	allowedPrefixes: readonly string[] = [],
): RootSearchViolation[] {
	const violations: RootSearchViolation[] = [];
	// 按管道/分号/逻辑运算切段，逐段看首个可执行命令。
	const segments = command.split(/[|;\n]|&&|\|\|/g);

	for (const raw of segments) {
		const segment = raw.trim();
		if (!segment) continue;

		const isFind = /(^|\s)find\s/.test(segment);
		// `grep -r` / `grep -R` 才是递归；不带 -r 的 grep 只读文件，不会遍历。
		// 标志位里 `r`/`R` 可以出现在任意位置（`-rn`、`-iR`），所以两侧都留 `[a-zA-Z]*`。
		const isRecursiveGrep = /(^|\s)grep\s+\S*\s*-[a-zA-Z]*[rR]/.test(segment);
		if (!isFind && !isRecursiveGrep) continue;

		const tokens = segment.split(/\s+/).filter(Boolean);
		const commandIndex = tokens.findIndex((token) => /(^|\/)(find|grep)$/.test(token));
		if (commandIndex < 0) continue;
		// 取命令后的非选项参数。grep 的第一个非选项参数是**模式**而不是路径，
		// 因此递归 grep 要跳过它，否则会把 `grep -rn foo /` 的 `foo` 当成起点。
		const positional = tokens
			.slice(commandIndex + 1)
			.filter((token) => !token.startsWith("-") && !token.includes("="));
		const candidate = isRecursiveGrep ? positional[1] : positional[0];
		if (!candidate) {
			// 没有显式起点时，find 默认 `.`（相对 cwd），不受根目录规则影响。
			continue;
		}

		const absolute = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
		const violation = detectRootSearch(absolute, allowedPrefixes);
		if (violation) violations.push(violation);
	}

	return violations;
}

/**
 * 把相对路径表述清楚，便于在错误信息里告诉用户"你其实想搜哪里"。
 */
export function describeRelativeToCwd(target: string, cwd: string): string {
	const rel = relative(cwd, target);
	return rel && !rel.startsWith("..") ? rel : target;
}
