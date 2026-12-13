/**
 * ACP 接入配置的前端客户端。
 *
 * 只做三件事：读现状、重新生成令牌。配置本身（编辑器命令）由后端算好返回，
 * 前端不重复推导地址——两处各算一遍必然有一天对不上。
 */

import { authorizedFetch } from "./client";

export interface AcpStatus {
	/** 是否已生成令牌。false 说明服务还没写过该文件。 */
	configured: boolean;
	/** 令牌明文；未生成时为 null。 */
	token: string | null;
	/** 令牌文件路径，用于排障时核对。 */
	tokenPath: string;
	/** 实例的访问地址。 */
	baseUrl: string;
	launch: {
		command: string;
		args: string[];
		/** 实例不在默认端口时改用这一组。 */
		argsWithUrl: string[];
	};
}

async function readJson<T>(response: Response): Promise<T> {
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new Error(text || `HTTP ${response.status}`);
	}
	return (await response.json()) as T;
}

export async function fetchAcpStatus(signal?: AbortSignal): Promise<AcpStatus> {
	const response = await authorizedFetch("/api/settings/acp", { signal });
	return readJson<AcpStatus>(response);
}

export async function rotateAcpToken(signal?: AbortSignal): Promise<AcpStatus> {
	const response = await authorizedFetch("/api/settings/acp/rotate", {
		method: "POST",
		signal,
	});
	return readJson<AcpStatus>(response);
}