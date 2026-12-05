/**
 * request-id.ts —— 生成**纯 HTTP 下也成立**的请求去重 id。
 *
 * 为什么需要这个模块：`crypto.randomUUID()` 只在 secure context（HTTPS 或
 * localhost）里存在。读者用局域网 IP 打开 NarraFork（例如 http://192.168.1.5:7778）
 * 时它是 `undefined`，调用即抛 `crypto.randomUUID is not a function`。切换工作目录
 * 这条路径上原本直接调用它，于是在这种部署形态下整个对话框点了没反应。
 *
 * 为什么不用 polyfill：`lib/legacy-browser-polyfills.ts` 顶部对此有明确决定 ——
 * `crypto.randomUUID` 的缺失是"当前页面本来就不该假设有它"，补一个假 UUID 会把
 * 这个判断掩盖掉。项目里已有的做法是**调用点规避**（见 `split-tree.ts` 的 `genId`），
 * 这里只是把同一个决定收敛成一处，而不是改变它。
 *
 * 为什么强度够：这里的 id 只用于请求幂等去重（`SwitchWorkingDirectoryRequest.requestId`
 * 的契约是 `string().trim().min(1).max(128)`，见 `server/lib/validators/workspace-context.ts`），
 * 不参与鉴权、不进入任何安全边界。它需要的是"同一用户重复点击几乎不会撞"，
 * 而不是密码学不可预测性 —— 后者才是 `randomUUID` 提供的、且这里并不需要的东西。
 *
 * 仍然优先用原生 `crypto.randomUUID()`：在安全上下文里它的实现更好（随机源更强、
 * 无碰撞顾虑），只是在不可用时不再抛错。
 */

/** 生成一个请求级唯一 id（合法 UUID v4，全小写带连字符）。 */
export function newRequestId(): string {
	// 原生优先：安全上下文下直接用引擎实现。
	const uuid = globalThis.crypto?.randomUUID;
	if (typeof uuid === "function") return uuid.call(globalThis.crypto);

	/*
	 * 回退：用 `crypto.getRandomValues` 手搓 UUID v4。
	 *
	 * 为什么不退回 Math.random：`getRandomValues` 在非安全上下文里**仍然可用**
	 * （它不在 secure-context-only 的名单里，只有 `randomUUID` / `subtle` 才是），
	 * 所以没有理由顺手牺牲随机质量。这样两条分支产出的都是同一形状的 UUID v4，
	 * 调用方不必关心自己拿到的是哪一种 —— 格式一致性比"能跑就行"更重要。
	 *
	 * 位运算照 RFC 4122：第 7 字节高 4 位置为版本 4，第 9 字节高 2 位置为变体 10。
	 */
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
