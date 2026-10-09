/**
 * 工作区成员投影的归属收敛与可读性门禁。
 *
 * 两条独立的缺陷各有一组用例：
 *
 *  - **双轴归属**：目录（stash）里的会话被加进工作区时，旧实现只写 `workspace_id`，
 *    不清 `stash_id`，于是一行同时属于工作区组和暂存容器——侧栏按工作区分组渲染，
 *    而暂存容器仍宣称拥有它，两套「谁渲染这一行」的判断给出不同答案。
 *  - **可读性**：工作区加入会话只检查工作区归不归调用者，不检查**会话**能不能读。
 *    叙述者是别人私有时，这条路径把别人的会话放上了自己的工作区面板。
 *
 * 装置与 `workspace-panel-service.test.ts` 保持一致（mock ../../../server/db 与
 * narrator-ws、真实迁移建表、afterEach cleanDb）。narrator 一律带 owner —— 无主叙述者
 * 是 `visibility = "private"` 且无 owner 无 grant，按 ACL 语义**无人可读**，
 * 用它当夹具会让「可读」的用例实际上测的是拒绝路径。
 *
 * 夹具里凡是断言 `workspace_id` 真的被写的用例，都必须同时给一条 `workspace:ws` 的
 * 容器行：`regroupContainers` 对找不到容器的成员会**丢掉指针**（既有的「孤儿变顶层」
 * 契约），少了头行就会让断言在无关的原因上失败。
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
	narrators,
	userPreferences,
	userRecentTabs,
	userRecentTabsMeta,
	users,
	workspacePanels,
	workspaces,
} from "../../../server/db/schema";
import { cleanDb, getTestDb } from "../../setup";

const { db, sqlite } = getTestDb();
const realDbModule = { ...(await import("../../../server/db")) };
const realNarratorWsModule = { ...(await import("../../../server/websocket/narrator-ws")) };
mock.module("../../../server/db", () => ({ db, sqlite }));
mock.module("../../../server/websocket/narrator-ws", () => ({
	broadcastToUser: () => {},
	getNarratorPresenceBatch: () => new Map(),
}));

const { addWorkspacePanel, removeWorkspacePanel } = await import(
	"../../../server/services/workspace-panel-service"
);
const { applyWorkspaceMembershipProjection } = await import(
	"../../../server/services/recent-tabs-service"
);

const USER = "projection-user";
const OTHER = "projection-other";
const NOW_ISO = "2026-08-01T00:00:00.000Z";
const NOW = new Date(NOW_ISO);

function seedUsers(): void {
	for (const id of [USER, OTHER]) {
		db.insert(users)
			.values({
				id,
				username: id,
				passwordHash: "test-password-hash",
				role: "user",
				createdAt: NOW_ISO,
			})
			.run();
	}
	db.insert(userPreferences)
		.values({
			id: "projection-pref",
			userId: USER,
			recentTabs: "[]",
			createdAt: NOW_ISO,
			updatedAt: NOW_ISO,
		})
		.run();
	db.insert(userRecentTabsMeta)
		.values({
			userId: USER,
			revision: 3,
			migratedAt: NOW_ISO,
			createdAt: NOW_ISO,
			updatedAt: NOW_ISO,
		})
		.run();
}

function seedWorkspace(id: string, userId = USER): void {
	db.insert(workspaces)
		.values({ id, userId, title: id, tree: "{}", createdAt: NOW, updatedAt: NOW })
		.run();
}

/**
 * 无主叙述者：`visibility` 走列默认值（private），没有 owner 也没有 grant，
 * 因此按 ACL 语义**谁都不能读**。夹具显式传 null 才拿得到这个形状。
 */
function seedUnownedNarrator(id: string): void {
	db.insert(narrators)
		.values({ id, title: id, ownerUserId: null, createdAt: NOW_ISO, updatedAt: NOW_ISO })
		.run();
}

function seedNarrator(id: string, ownerUserId: string | null = USER): void {
	db.insert(narrators)
		.values({ id, title: id, ownerUserId, createdAt: NOW_ISO, updatedAt: NOW_ISO })
		.run();
}

/** 一行侧栏标签，可带任意一轴的归属（stashId / workspaceId）。 */
function seedTab(input: {
	id: string;
	tabKey: string;
	type?: "narrator" | "stash" | "workspace";
	entityId: string;
	workspaceId?: string;
	stashId?: string;
	sortOrder: number;
	representedNarratorId?: string;
	title?: string;
}): void {
	db.insert(userRecentTabs)
		.values({
			id: input.id,
			userId: USER,
			tabKey: input.tabKey,
			section: "work",
			type: input.type ?? "narrator",
			entityId: input.entityId,
			representedNarratorId: input.representedNarratorId ?? null,
			workspaceId: input.workspaceId ?? null,
			stashId: input.stashId ?? null,
			title: input.title ?? input.entityId,
			lastVisitedAt: 100 - input.sortOrder,
			sortOrder: input.sortOrder,
			createdAt: NOW_ISO,
			updatedAt: NOW_ISO,
		})
		.run();
}

function storedRow(tabKey: string) {
	return db
		.select({
			stashId: userRecentTabs.stashId,
			workspaceId: userRecentTabs.workspaceId,
			pinned: userRecentTabs.pinned,
		})
		.from(userRecentTabs)
		.where(and(eq(userRecentTabs.userId, USER), eq(userRecentTabs.tabKey, tabKey)))
		.get();
}

function panelRows(workspaceId: string) {
	return db
		.select()
		.from(workspacePanels)
		.where(eq(workspacePanels.workspaceId, workspaceId))
		.all();
}

/**
 * 工作区容器行本身。
 *
 * `regroupContainers` 只保留「容器在列表中」的归属：成员指向一个不存在的头行时会被
 * 降级成顶层并清掉指针。所以任何断言 `workspace_id` 真被写下的夹具都必须带上它。
 */
function seedWorkspaceTab(workspaceId: string, sortOrder = 0): void {
	seedTab({
		id: `tab-${workspaceId}`,
		tabKey: `workspace:${workspaceId}`,
		type: "workspace",
		entityId: workspaceId,
		sortOrder,
	});
}

function storedRevision(): number | undefined {
	return db
		.select({ revision: userRecentTabsMeta.revision })
		.from(userRecentTabsMeta)
		.where(eq(userRecentTabsMeta.userId, USER))
		.get()?.revision;
}

beforeEach(() => seedUsers());
afterEach(() => cleanDb(sqlite));
afterAll(() => {
	mock.module("../../../server/db", () => realDbModule);
	mock.module("../../../server/websocket/narrator-ws", () => realNarratorWsModule);
	mock.restore();
});

describe("joining a workspace releases the stash axis", () => {
	it("clears stashId and really writes the panel", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("n1");
		seedTab({
			id: "tab-stash",
			tabKey: "stash:stash-1",
			type: "stash",
			entityId: "stash-1",
			sortOrder: 0,
		});
		seedTab({
			id: "tab-n1",
			tabKey: "narrator:n1",
			entityId: "n1",
			stashId: "stash-1",
			representedNarratorId: "n1",
			sortOrder: 1,
		});

		const { created } = await addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "n1" });

		expect(created).toBe(true);
		// 面板真的落库（不是只改了侧栏投影）。
		expect(panelRows("ws").map((row) => row.narratorId)).toEqual(["n1"]);
		// 归属收敛到工作区这一轴：不能两轴同时占。
		expect(storedRow("narrator:n1")).toMatchObject({ stashId: null, workspaceId: "ws" });
	});

	it("releases the pointer through the service entry point too", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		// 叙述者行必须真的在库里：面板行对 narrators 有外键，否则事务会先撞外键而不是
		// 走到这条用例要断言的收敛路径上。
		seedNarrator("n1");
		seedTab({
			id: "tab-stash",
			tabKey: "stash:stash-1",
			type: "stash",
			entityId: "stash-1",
			sortOrder: 1,
		});
		seedTab({
			id: "tab-n1",
			tabKey: "narrator:n1",
			entityId: "n1",
			stashId: "stash-1",
			representedNarratorId: "n1",
			sortOrder: 2,
		});

		const result = await applyWorkspaceMembershipProjection(USER, {
			narratorId: "n1",
			workspaceId: "ws",
			panelMembership: {
				action: "insert",
				row: {
					id: "panel-n1",
					workspaceId: "ws",
					kind: "narrator",
					narratorId: "n1",
					configJson: null,
					sortOrder: 1000,
					createdAt: NOW,
					updatedAt: NOW,
				},
			},
		});

		expect(result.changed).toBe(true);
		expect(panelRows("ws").map((row) => row.narratorId)).toEqual(["n1"]);
		expect(storedRow("narrator:n1")).toMatchObject({ stashId: null, workspaceId: "ws" });
	});

	it("converges an already-attached row that still carries a stash pointer", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("n1");
		seedTab({
			id: "tab-stash",
			tabKey: "stash:stash-1",
			type: "stash",
			entityId: "stash-1",
			sortOrder: 1,
		});
		// 旧数据留下的双轴行：两个指针都在。
		seedTab({
			id: "tab-n1",
			tabKey: "narrator:n1",
			entityId: "n1",
			workspaceId: "ws",
			stashId: "stash-1",
			representedNarratorId: "n1",
			sortOrder: 2,
		});
		// 面板已是成员：这条走的是「已存在」的幂等分支，收敛仍必须发生。
		db.insert(workspacePanels)
			.values({
				id: "panel-existing",
				workspaceId: "ws",
				kind: "narrator",
				narratorId: "n1",
				configJson: null,
				sortOrder: 1000,
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();

		const { panel, created } = await addWorkspacePanel(USER, "ws", {
			kind: "narrator",
			narratorId: "n1",
		});

		// 幂等：返回既有面板，不再写第二行。
		expect(created).toBe(false);
		expect(panel.id).toBe("panel-existing");
		expect(panelRows("ws")).toHaveLength(1);
		expect(storedRow("narrator:n1")).toMatchObject({ stashId: null, workspaceId: "ws" });
	});

	it("keeps a released pointer cleared on the way out of a workspace", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("n1");
		seedTab({
			id: "tab-n1",
			tabKey: "narrator:n1",
			entityId: "n1",
			representedNarratorId: "n1",
			sortOrder: 1,
		});
		const { panel } = await addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "n1" });

		await removeWorkspacePanel(USER, "ws", panel.id);

		// 移出工作区只释放工作区这一轴，不该把行恢复成暂存成员。
		expect(storedRow("narrator:n1")).toMatchObject({ stashId: null, workspaceId: null });
	});

	/**
	 * A stash container id is not a narrator id.
	 *
	 * Two independent guards stand between "a container id arrived as a workspace
	 * member" and the three-level shape (workspace → stash → session):
	 *
	 *  - the read gate in `addWorkspacePanel` looks the id up in `narrators`, and a
	 *    container id is not one, so the request 404s before anything is written;
	 *  - the projection matches rows by `getTabNarratorId`, which is undefined for a
	 *    `stash` — so even a caller reaching `applyWorkspaceMembershipProjection`
	 *    directly cannot put a container into a workspace.
	 *
	 * This case pins the FIRST one, because it is the reachable path; the projection's
	 * own container branch stays as defence in depth for a future widening of that match.
	 */
	it("refuses a stash container id used as a workspace member, leaving storage untouched", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedTab({ id: "tab-a", tabKey: "stash:a", type: "stash", entityId: "a", sortOrder: 1 });
		seedTab({
			id: "tab-b",
			tabKey: "stash:b",
			type: "stash",
			entityId: "b",
			stashId: "a",
			sortOrder: 2,
		});
		seedTab({
			id: "tab-member",
			tabKey: "narrator:member",
			entityId: "member",
			stashId: "a",
			representedNarratorId: "member",
			sortOrder: 3,
		});
		const before = {
			rows: db.select().from(userRecentTabs).all(),
			panels: panelRows("ws"),
			revision: storedRevision(),
		};

		await expect(
			addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "a" }),
		).rejects.toThrow(/not found/i);

		// 拒绝在任何写之前：没有面板、没有标签改动、revision 不动，容器与其成员仍是一级 + 二级。
		expect({
			rows: db.select().from(userRecentTabs).all(),
			panels: panelRows("ws"),
			revision: storedRevision(),
		}).toEqual(before);
		expect(storedRow("stash:a")).toMatchObject({ stashId: null, workspaceId: null });
		expect(storedRow("narrator:member")).toMatchObject({ stashId: "a", workspaceId: null });
	});
});

describe("a narrator panel requires read access to the narrator", () => {
	it("refuses an unreadable narrator and writes nothing", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedUnownedNarrator("private-n1");
		const before = { panels: panelRows("ws"), revision: storedRevision() };

		await expect(
			addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "private-n1" }),
		).rejects.toThrow(/not found/i);

		expect({ panels: panelRows("ws"), revision: storedRevision() }).toEqual(before);
	});

	it("refuses a narrator owned by someone else", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("theirs", OTHER);
		const before = { panels: panelRows("ws"), revision: storedRevision() };

		await expect(
			addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "theirs" }),
		).rejects.toThrow(/not found/i);

		// 拒绝发生在任何写之前：没有面板行，revision 不前进。
		expect({ panels: panelRows("ws"), revision: storedRevision() }).toEqual(before);
	});

	it("does not attach a sidebar tab for a refused narrator", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("theirs", OTHER);
		seedTab({
			id: "tab-theirs",
			tabKey: "narrator:theirs",
			entityId: "theirs",
			representedNarratorId: "theirs",
			sortOrder: 1,
		});

		await expect(
			addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "theirs" }),
		).rejects.toThrow(/not found/i);

		// 侧栏投影也没被改动：拒绝必须整体无副作用。
		expect(storedRow("narrator:theirs")).toMatchObject({ workspaceId: null, stashId: null });
	});

	it("refuses a narrator id that does not exist", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");

		await expect(
			addWorkspacePanel(USER, "ws", { kind: "narrator", narratorId: "ghost" }),
		).rejects.toThrow(/not found/i);
		expect(panelRows("ws")).toHaveLength(0);
	});

	it("accepts a readable narrator owned by the caller", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");
		seedNarrator("mine");
		seedTab({
			id: "tab-mine",
			tabKey: "narrator:mine",
			entityId: "mine",
			representedNarratorId: "mine",
			sortOrder: 1,
		});

		const { panel, created } = await addWorkspacePanel(USER, "ws", {
			kind: "narrator",
			narratorId: "mine",
		});

		expect(created).toBe(true);
		expect(panel.narratorId).toBe("mine");
		expect(panelRows("ws").map((row) => row.narratorId)).toEqual(["mine"]);
		expect(storedRow("narrator:mine")?.workspaceId).toBe("ws");
	});

	it("keeps the read gate off non-narrator kinds", async () => {
		seedWorkspace("ws");
		seedWorkspaceTab("ws");

		// 终端 / webview 没有归属叙述者，不能因为叙述者门禁而一起被拦。
		const { created } = await addWorkspacePanel(USER, "ws", {
			kind: "terminal",
			config: { panelType: "terminal", terminalConfig: { cwd: "/x" } },
		});

		expect(created).toBe(true);
		expect(panelRows("ws")).toHaveLength(1);
	});
});
