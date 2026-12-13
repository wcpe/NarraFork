/**
 * ACP 桥进程访问本机实例的凭据。
 *
 * 桥进程由编辑器（IDEA）以子进程拉起，没有浏览器会话，也就没有用户会话令牌。
 * 之前考虑过让用户在编辑器配置里粘贴会话令牌，但会话令牌有绝对有效期上限
 * （`ABSOLUTE_SESSION_MAX_SECONDS`），到期必须重新粘贴——对编辑器集成来说是不可接受的。
 *
 * 这里的做法与管理器面板令牌（`lib/manager-token.ts`）同构，只是凭据换了来源：
 *   - 服务端首次启动时生成本机令牌，写到 `$NARRAFORK_HOME/acp-token`（仅属主可读）；
 *   - 桥进程读同一个文件，带着它调用回环接口；
 *   - 放行条件是"TCP 对端是回环地址"且"Bearer 等于该令牌"，两条同时成立。
 *
 * 不使用解析后的 clientIp：它会采纳受信代理上的 X-Forwarded-For，
 * 反向代理能把外部请求伪装成 127.0.0.1。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isTrustedProxyAddress } from "./client-ip";
import { getNarraforkPath } from "./narrafork-home";

const LOOPBACK_CIDRS = ["127.0.0.0/8", "::1/128"];

/** 令牌文件名；与设置、数据库同目录，备份时一起走。 */
export const ACP_TOKEN_FILENAME = "acp-token";

export function getAcpTokenPath(): string {
	return getNarraforkPath(ACP_TOKEN_FILENAME);
}

/** 当前进程持有的令牌。服务端在启动时填一次；桥进程从文件读。 */
let cachedToken: string | undefined;

/**
 * 读出或首次生成令牌。
 *
 * 生成而不是每次重写：桥进程没有重启时机可依赖，令牌一旦被编辑器配置引用就必须稳定，
 * 否则已经在跑的会话会在下一次请求时全部失效。
 */
export function ensureAcpToken(path = getAcpTokenPath()): string {
	if (cachedToken) return cachedToken;
	const existing = readAcpTokenFrom(path);
	if (existing) {
		cachedToken = existing;
		return existing;
	}
	const token = randomBytes(32).toString("base64url");
	mkdirSync(dirname(path), { recursive: true });
	// 先以 0600 创建再写入，避免中间态短暂可被其他用户读到。
	writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "w" });
	// Windows 上 mode 不生效（NTFS ACL 才是权限模型），但不该让它成为失败原因。
	try {
		chmodSync(path, 0o600);
	} catch {
		// 权限收紧失败不阻断启动：文件已经在用户自己的数据目录里。
	}
	cachedToken = token;
	return token;
}

function readAcpTokenFrom(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	const raw = readFileSync(path, "utf8").trim();
	return raw.length > 0 ? raw : undefined;
}

export function readAcpToken(path = getAcpTokenPath()): string | undefined {
	if (cachedToken) return cachedToken;
	const existing = readAcpTokenFrom(path);
	if (existing) cachedToken = existing;
	return existing;
}

/** 测试用：忘掉缓存，让下一次调用重新读文件。 */
export function resetAcpTokenCacheForTests(): void {
	cachedToken = undefined;
}

/**
 * 重新生成令牌，并立即让进程内缓存生效。
 *
 * 为什么需要"重新生成"：令牌可能已经泄漏（贴进过聊天、写进过共享配置），
 * 或者用户想一次作废所有已配置的编辑器连接。旧令牌在写盘那一刻即失效——
 * 因为鉴权比对的是内存里的值，不是文件。
 *
 * 返回新令牌，供调用方在界面上一次性展示。
 */
export function regenerateAcpToken(path = getAcpTokenPath()): string {
	const token = randomBytes(32).toString("base64url");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "w" });
	try {
		chmodSync(path, 0o600);
	} catch {
		// 与 ensureAcpToken 同理：收紧失败不阻断，文件已在用户自己的数据目录里。
	}
	cachedToken = token;
	return token;
}

/**
 * 读出令牌明文，供设置页展示。
 *
 * 这是一个刻意的选择：本机文件谁都能读，把它藏起来只会让用户在配置编辑器时
 * 不得不自己去翻文件。展示它需要管理员会话（路由层把关），且只在本机可用。
 */
export function revealAcpToken(): string | undefined {
	return readAcpToken();
}

/**
 * 回环请求 + 正确令牌才放行。
 *
 * 与 `isManagerTokenAuthorized` 用同一套判定条件，不复用函数是为了让两处凭据
 * 的语义各自独立：将来收紧其中一个不该顺手改掉另一个的能力。
 */
export function isAcpTokenAuthorized(input: {
	peerIp: string | null | undefined;
	authorization: string | null | undefined;
	expectedToken: string | null | undefined;
}): boolean {
	const expected = input.expectedToken?.trim();
	if (!expected) return false;
	if (!isTrustedProxyAddress(input.peerIp, LOOPBACK_CIDRS)) return false;
	const presented = bearerToken(input.authorization);
	if (!presented) return false;
	const actual = Buffer.from(presented);
	const wanted = Buffer.from(expected);
	// 长度不等时 timingSafeEqual 会抛错，先比长度；长度本身不是秘密。
	return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export function bearerToken(header: string | null | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
	const token = match?.[1];
	return token && token.length > 0 ? token : undefined;
}