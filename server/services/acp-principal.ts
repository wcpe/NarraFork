/**
 * 把本机 ACP 令牌解析成一个用户身份。
 *
 * ACP 协议本身没有"登录"概念：编辑器拉起桥进程时没人会去点授权页。
 * 所以桥进程的请求需要一个无需交互、但又不弱化 ACL 的身份。做法是把它映射成
 * **实例管理员**——实例的第一位用户（注册时角色固定为 admin 的引导账户）。
 *
 * 选择"管理员"而不是"某个固定用户"的理由：
 *   - 桥进程是用户在自己机器上主动配置的，权限本就等同于本机操作者；
 *   - 它会创建自己并不预先持有的 narrator，需要跨会话可见性；
 *   - ACL 完全复用，不需要在授权层开任何"跳过检查"的口子。
 *
 * 令牌本身只证明"调用方是本机持有该文件的人"，不携带任何用户选择。
 */

import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";
import { readQueryFirst } from "../db/worker-read";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";

export interface AcpPrincipal {
	sub: string;
	role: "admin" | "user";
	iat: number;
	exp: number;
}

/**
 * 找出桥进程应当代表的账户。
 *
 * 优先取管理员；实例里还没有管理员时（尚未完成引导），退回任意一个账户，
 * 这样"刚装好就想在 IDEA 里试"不会被一句 403 挡住。两者都没有说明实例还没初始化，
 * 那是配置问题，给一条能看懂的报错。
 */
async function resolveAcpUser(): Promise<{ id: string; role: "admin" | "user" }> {
	const admin = await readQueryFirst(
		db.select({ id: users.id, role: users.role }).from(users).where(eq(users.role, "admin")).limit(1),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 5_000 },
	);
	if (admin) return admin;

	const any = await readQueryFirst(
		db.select({ id: users.id, role: users.role }).from(users).limit(1),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 5_000 },
	);
	if (any) return any;

	throw new AppError(
		"NarraFork 实例还没有任何账户，请先在网页端完成初始化再使用 ACP",
		409,
		"ACP_NO_USER",
	);
}

/** 缓存账户解析结果：每个请求都查一次库没有意义，变了也只是下一次重启的事。 */
let cached: { id: string; role: "admin" | "user" } | undefined;

export async function resolveAcpPrincipal(): Promise<AcpPrincipal> {
	if (!cached) {
		cached = await resolveAcpUser();
		logger.info("ACP bridge authenticated as instance account", {
			userId: cached.id,
			role: cached.role,
		});
	}
	const now = Math.floor(Date.now() / 1000);
	return {
		sub: cached.id,
		role: cached.role,
		iat: now,
		// ACP 令牌不走会话表，因此没有真实到期时间；
		// 这个字段只用于满足 SessionPayload 的形状，不参与任何有效期判定。
		exp: now + 3600,
	};
}

/** 测试用：忘掉缓存的账户。 */
export function resetAcpPrincipalCacheForTests(): void {
	cached = undefined;
}