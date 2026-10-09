/**
 * 暂存层级与容量守卫：只针对「写入后留下的完整状态」才看得见的缺陷。
 *
 * 这两组用例覆盖的是单看请求体无法发现的形状：
 *
 *  - **层级**：把「已经装着二级容器的根目录 A」再放进另一个根目录 C，请求里只提到
 *    A→C 这一条边，逐行看每一条边都合法，但完整父子关系是 C→A→B 的三级。
 *    因此校验必须按**写入后的整棵树**判定，而不是只看 incoming 那一行的一跳。
 *  - **容量**：一条**已存在**的顶层会话被收进暂存时，它的 key 没变。按 key 比较的
 *    「有没有新行」判据会认为什么都没发生，于是顶格时这条收纳绕过了预算。
 *    预算关心的量是**暂存行数**，所以判据必须是净增量。
 *
 * 装置与 `recent-tabs-stash.test.ts` 保持一致（mock ../../../server/db 与 narrator-ws、
 * 真实迁移建表、afterEach cleanDb）。
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
	type PersistedRecentTab,
	RECENT_TABS_STASH_LIMIT,
	RECENT_TABS_STORAGE_LIMIT,
} from "@shared/recent-tabs";
import { eq } from "drizzle-orm";
import {
	userPreferences,
	userRecentTabs,
	userRecentTabsMeta,
	users,
} from "../../../server/db/schema";
import { cleanDb, getTestDb } from "../../setup";

const { db, sqlite } = getTestDb();
const broadcasts: Array<{ userId: string; event: Record<string, unknown> }> = [];
const realDbModule = { ...(await import("../../../server/db")) };
const realNarratorWsModule = { ...(await import("../../../server/websocket/narrator-ws")) };
mock.module("../../../server/db", () => ({ db, sqlite }));
mock.module("../../../server/websocket/narrator-ws", () => ({
	broadcastToUser: (userId: string, event: Record<string, unknown>) => {
		broadcasts.push({ userId, event });
	},
	getNarratorPresenceBatch: () => new Map(),
}));

const recentTabs = await import("../../../server/services/recent-tabs-service");

const USER = "user-1";
const NOW = "2026-07-19T00:00:00.000Z";
const NESTING_CODE = "RECENT_TABS_STASH_NESTING_VIOLATION";
const CAPACITY_CODE = "RECENT_TABS_STASH_CAPACITY_EXCEEDED";

function seedLegacyTabs(tabs: PersistedRecentTab[], userId = USER): void {
	db.insert(users)
		.values({
			id: userId,
			username: userId,
			passwordHash: "test-password-hash",
			role: "user",
			createdAt: NOW,
		})
		.run();
	db.insert(userPreferences)
		.values({
			id: `pref-${userId}`,
			userId,
			recentTabs: JSON.stringify(tabs),
			createdAt: NOW,
			updatedAt: NOW,
		})
		.run();
}

function makeTab(id: string, overrides: Partial<PersistedRecentTab> = {}): PersistedRecentTab {
	return {
		type: "narrator",
		id,
		title: `Tab ${id}`,
		lastVisitedAt: 10_000 - Number(id.replace(/\D/g, "") || 0),
		...overrides,
	};
}

function stash(id: string, overrides: Partial<PersistedRecentTab> = {}): PersistedRecentTab {
	return makeTab(id, { type: "stash", title: `Stash ${id}`, ...overrides });
}

/** 持久化后的 (key, stashId, workspaceId)，用来断言归属本身而不只是行集合。 */
function storedStashRows(): Array<{
	key: string;
	stashId: string | null;
	workspaceId: string | null;
}> {
	return db
		.select({
			key: userRecentTabs.tabKey,
			stashId: userRecentTabs.stashId,
			workspaceId: userRecentTabs.workspaceId,
		})
		.from(userRecentTabs)
		.where(eq(userRecentTabs.userId, USER))
		.orderBy(userRecentTabs.sortOrder)
		.all();
}

function storedKeys(): string[] {
	return storedStashRows().map((row) => row.key);
}

function storedRevision(): number | undefined {
	return db
		.select({ revision: userRecentTabsMeta.revision })
		.from(userRecentTabsMeta)
		.where(eq(userRecentTabsMeta.userId, USER))
		.get()?.revision;
}

/** 存储快照：拒绝时用它证明「一行都没动、revision 也没前进」。 */
function storageSnapshot() {
	return {
		rows: storedStashRows(),
		revision: storedRevision(),
	};
}

/**
 * 让暂存用量恰好等于 `RECENT_TABS_STASH_LIMIT`：s1 ← s2 ← 198 个成员，
 * 外加三条顶层普通行（总数 202，远低于 500 的存储上限）。
 */
function stashAtCeiling(): PersistedRecentTab[] {
	const tabs = [stash("s1"), stash("s2", { stashId: "s1" })];
	for (let index = 0; index < RECENT_TABS_STASH_LIMIT - 2; index++) {
		tabs.push(makeTab(`a-${index}`, { stashId: "s2" }));
	}
	tabs.push(makeTab("n-1"), makeTab("n-2"), makeTab("n-3"));
	return tabs;
}

beforeEach(() => {
	broadcasts.length = 0;
});

afterEach(() => cleanDb(sqlite));

afterAll(() => {
	mock.module("../../../server/db", () => realDbModule);
	mock.module("../../../server/websocket/narrator-ws", () => realNarratorWsModule);
	mock.restore();
});

describe("recent-tabs stash hierarchy is judged on the merged tree", () => {
	it("refuses moving a root stash that already holds a second-level stash under another root", async () => {
		// a-root 是合法的一级容器，它名下的 b-sub 是合法的二级容器：两级，各自单看都对。
		seedLegacyTabs([stash("a-root"), stash("b-sub", { stashId: "a-root" }), stash("c-root")]);
		await recentTabs.ensureMigrated(USER);
		const snapshot = storageSnapshot();

		// 请求里只有 a-root → c-root 这一条边，而 a-root 自己还装着 b-sub：
		// 落库后是 c-root → a-root → b-sub，即三级。逐行只看 incoming 那一跳是查不出来的。
		await expect(
			recentTabs.upsertRecentTab(USER, stash("a-root", { stashId: "c-root" })),
		).rejects.toMatchObject({ statusCode: 422, code: NESTING_CODE });

		expect(storageSnapshot()).toEqual(snapshot);
	});

	it("still allows moving a top-level stash under another root when nothing is inside it", async () => {
		seedLegacyTabs([stash("b-sub"), stash("a-root"), stash("c-root")]);
		await recentTabs.ensureMigrated(USER);

		// 反向对照：同一个动作，区别只在 a-root 名下没有子容器。空容器搬进去是合法的两级。
		const result = await recentTabs.upsertRecentTab(USER, stash("a-root", { stashId: "c-root" }));

		expect(result.changed).toBe(true);
		expect(storedStashRows().map((row) => [row.key, row.stashId])).toEqual([
			["stash:b-sub", null],
			["stash:c-root", null],
			["stash:a-root", "c-root"],
		]);
	});

	it("refuses the same move through the batch path", async () => {
		seedLegacyTabs([stash("a-root"), stash("b-sub", { stashId: "a-root" }), stash("c-root")]);
		await recentTabs.ensureMigrated(USER);
		const snapshot = storageSnapshot();

		await expect(
			recentTabs.upsertRecentTabsBatch(USER, [stash("a-root", { stashId: "c-root" })]),
		).rejects.toMatchObject({ statusCode: 422, code: NESTING_CODE });

		expect(storageSnapshot()).toEqual(snapshot);
	});

	it("refuses self-containment and a two-stash cycle", async () => {
		seedLegacyTabs([stash("s1"), stash("s2", { stashId: "s1" })]);
		await recentTabs.ensureMigrated(USER);

		await expect(
			recentTabs.upsertRecentTab(USER, stash("s1", { stashId: "s1" })),
		).rejects.toMatchObject({ statusCode: 422, code: NESTING_CODE });

		// s2 已在一级容器 s1 里面：把 s1 指回 s2 会让两者互为祖先，任何顶层容器都到不了它们。
		await expect(
			recentTabs.upsertRecentTab(USER, stash("s1", { stashId: "s2" })),
		).rejects.toMatchObject({ statusCode: 422, code: NESTING_CODE });

		expect(storedStashRows().map((row) => [row.key, row.stashId])).toEqual([
			["stash:s1", null],
			["stash:s2", "s1"],
		]);
	});

	it("keeps accepting a legal two-level snapshot and releasing an orphaned pointer", async () => {
		seedLegacyTabs([]);
		await recentTabs.ensureMigrated(USER);

		await recentTabs.restoreRecentTabs(USER, {
			tabs: [stash("s1"), stash("s2", { stashId: "s1" }), makeTab("m-1", { stashId: "s2" })],
		});
		expect(storedStashRows().map((row) => [row.key, row.stashId])).toEqual([
			["stash:s1", null],
			["stash:s2", "s1"],
			["narrator:m-1", "s2"],
		]);

		// 指向已删除容器的行仍降级成顶层，而不是让整次恢复失败。
		await recentTabs.restoreRecentTabs(USER, {
			tabs: [makeTab("orphan", { stashId: "gone" })],
		});
		expect(storedStashRows().map((row) => [row.key, row.stashId])).toEqual([
			["narrator:orphan", null],
		]);
	});
});

describe("recent-tabs stash budget counts rows, not keys", () => {
	it("refuses filing an EXISTING top-level session into a stash at the ceiling", async () => {
		seedLegacyTabs(stashAtCeiling());
		await recentTabs.ensureMigrated(USER);
		const snapshot = storageSnapshot();

		// n-1 早就有行，所以它的 key 不是新的——按 key 判断会认为「没新增」而放行，
		// 实际却是暂存从 200 涨到 201。预算必须按行数净增判定。
		await expect(
			recentTabs.upsertRecentTab(USER, makeTab("n-1", { stashId: "s1" })),
		).rejects.toMatchObject({ statusCode: 422, code: CAPACITY_CODE });

		expect(storageSnapshot()).toEqual(snapshot);
	});

	it("refuses filing an EXISTING workspace member into a stash at the ceiling", async () => {
		const tabs = stashAtCeiling();
		tabs.push(makeTab("ws-1", { type: "workspace" }));
		tabs.push(makeTab("in-ws", { workspaceId: "ws-1" }));
		seedLegacyTabs(tabs);
		await recentTabs.ensureMigrated(USER);
		const snapshot = storageSnapshot();

		// 显式带上 workspaceId 是「移出工作区并收纳」的意图，行本身仍然不是新行；
		// 净增仍然是 1，所以照样要被预算挡住。
		await expect(
			recentTabs.upsertRecentTab(USER, makeTab("in-ws", { stashId: "s2", workspaceId: null })),
		).rejects.toMatchObject({ statusCode: 422, code: CAPACITY_CODE });

		expect(storageSnapshot()).toEqual(snapshot);
	});

	it("accepts a net-zero move between containers at the ceiling", async () => {
		seedLegacyTabs(stashAtCeiling());
		await recentTabs.ensureMigrated(USER);

		// 对照：已在暂存里的行只是换容器，行数一行不多，顶格时必须放行。
		const result = await recentTabs.upsertRecentTab(USER, makeTab("a-0", { stashId: "s1" }));

		expect(result.changed).toBe(true);
		expect(storedStashRows().find((row) => row.key === "narrator:a-0")?.stashId).toBe("s1");
		expect(storedKeys()).toHaveLength(RECENT_TABS_STASH_LIMIT + 3);
	});

	it("accepts releasing a session from a stash at the ceiling", async () => {
		seedLegacyTabs(stashAtCeiling());
		await recentTabs.ensureMigrated(USER);

		await recentTabs.upsertRecentTab(USER, makeTab("a-0", { stashId: null }));

		expect(storedStashRows().find((row) => row.key === "narrator:a-0")?.stashId ?? null).toBe(null);
		expect(storedKeys()).toHaveLength(RECENT_TABS_STASH_LIMIT + 3);
	});

	it("accepts the last free slot and refuses the one past it", async () => {
		// 199/200：先把一行移出暂存腾出一个名额，再收纳一条已有会话刚好占满。
		const tabs = stashAtCeiling();
		seedLegacyTabs(tabs);
		await recentTabs.ensureMigrated(USER);
		await recentTabs.upsertRecentTab(USER, makeTab("a-0", { stashId: null }));

		const result = await recentTabs.upsertRecentTab(USER, makeTab("n-1", { stashId: "s1" }));
		expect(result.changed).toBe(true);
		expect(
			storedStashRows().filter((row) => row.stashId || row.key.startsWith("stash:")),
		).toHaveLength(RECENT_TABS_STASH_LIMIT);

		// 现在正好 200：下一条已有会话收纳必须被拒。
		await expect(
			recentTabs.upsertRecentTab(USER, makeTab("n-2", { stashId: "s1" })),
		).rejects.toMatchObject({ statusCode: 422, code: CAPACITY_CODE });
		expect(storedStashRows().find((row) => row.key === "narrator:n-2")?.stashId ?? null).toBe(null);
	});

	it("keeps the storage limit and stash budget independent", async () => {
		seedLegacyTabs(stashAtCeiling());
		await recentTabs.ensureMigrated(USER);

		// 暂存顶格不影响普通会话：顶层新增仍然照常，并由 500 行的存储上限管。
		await recentTabs.upsertRecentTab(USER, makeTab("plain-new"));
		expect(storedKeys()).toContain("narrator:plain-new");
		expect(storedKeys()).toHaveLength(RECENT_TABS_STASH_LIMIT + 4);
		expect(RECENT_TABS_STASH_LIMIT + 4).toBeLessThanOrEqual(RECENT_TABS_STORAGE_LIMIT);
	});
});
