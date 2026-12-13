/**
 * ACP 接入配置的读写。
 *
 * 为什么要一个页面而不是让用户自己去翻文件：
 *   - 令牌文件在 `~/.narrafork/acp-token`，用户既不知道路径也不知道它是什么；
 *   - 编辑器配置需要"启动命令 + 参数 + 令牌"，缺一项就连不上；
 *   - 令牌泄漏后需要能一键作废旧连接。
 *
 * 权限：管理会话。这等价于把本机 ACP 能力交给别人，与"关闭服务"同级的敏感操作，
 * 不能由普通用户拿到。路由本身走全局鉴权，这里再显式要求管理员。
 */

import { Hono } from "hono";
import { z } from "zod";
import { getAcpTokenPath, regenerateAcpToken, revealAcpToken } from "../lib/acp-local-token";
import { ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import { requireAdmin } from "../middleware/auth";
import { settings } from "../lib/settings";
import { getLocalServerOrigin } from "../lib/server-restart";

export const acpRoutes = new Hono();

/**
 * 编辑器该连的地址。
 *
 * 用运行时注册的真实监听地址，而不是设置文件里的值：启动参数（`--port=7793`）
 * 与"默认端口被占用时回退"都只体现在运行时地址上，读设置会拿到一个连不上的端口。
 * 尚未开始监听时才回落到设置值。
 */
function bridgeBaseUrl(): string {
	const live = getLocalServerOrigin();
	if (live) return live;
	const host = settings.server.host?.trim();
	// 监听在通配地址时客户端仍应连回环。
	const usableHost = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
	return `http://${usableHost}:${settings.server.port}`;
}

/**
 * 给用户的接入信息。
 *
 * 令牌明文随 GET 返回：它就在本机文件里，藏起来只会迫使用户自己去翻。
 *
 * 权限上要求管理员，而 ACP 令牌本身也被解析成管理员（见 services/acp-principal.ts），
 * 因此桥进程也能读这个接口——这是有意的：它本来就能以管理员身份做任何事，
 * 这里多拦一道只会让"桥进程自检配置"多一条死路，换不来任何实际保护。
 * 真正的边界是**回环地址**，非本机来源拿不到 ACP 令牌。
 */
acpRoutes.get("/", requireAdmin, (c) => {
	const token = revealAcpToken();
	return c.json({
		/** 是否已经生成过令牌。没有说明服务还没启动过，或文件被删了。 */
		configured: Boolean(token),
		token: token ?? null,
		tokenPath: getAcpTokenPath(),
		baseUrl: bridgeBaseUrl(),
		/** 编辑器应当填的启动命令示例（相对当前运行方式）。 */
		launch: {
			command: "narrafork",
			args: ["--acp"],
			/** 实例不在默认端口时才需要。 */
			argsWithUrl: ["--acp", `--url=${bridgeBaseUrl()}`],
		},
	});
});

const rotateSchema = z.object({}).optional();

/** 重新生成令牌：旧令牌立即失效，所有已配置的编辑器需要改用新值。 */
acpRoutes.post("/rotate", requireAdmin, async (c) => {
	// 请求体可以为空；给了内容就必须是合法 JSON。
	const raw = await c.req.text();
	if (raw.trim()) {
		const parsed = rotateSchema.safeParse(JSON.parse(raw));
		if (!parsed.success) throw new ValidationError("Invalid rotate request");
	}
	const token = regenerateAcpToken();
	logger.info("ACP bridge token regenerated", { path: getAcpTokenPath() });
	return c.json({ configured: true, token, tokenPath: getAcpTokenPath() });
});