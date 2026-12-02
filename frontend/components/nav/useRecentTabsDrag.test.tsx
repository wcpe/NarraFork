import { afterEach, beforeEach, expect, it, jest, spyOn } from "bun:test";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { QueryClient } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { RecentTab } from "../../hooks/recent-tabs-utils";
import { recentTabsSectionQueryKey } from "../../hooks/useRecentTabs";
import { api } from "../../lib/api";
import { clearToken, confirmAuthUser, setToken } from "../../lib/api/client";
import {
	cancelDrag,
	getPanelDrag,
	onPanelDragEnd,
	PANEL_DROP_PRIORITY,
	registerPanelDropTarget,
	startDragManual,
} from "../../lib/panel-drag";
import { getRecentTabsScope } from "../../lib/recent-tabs-owner";
import { useRecentTabExternalDrop } from "./useRecentTabExternalDrop";
import { type UseRecentTabsDragOptions, useRecentTabsDrag } from "./useRecentTabsDrag";

const tab = (id: string, fields: Partial<RecentTab> = {}): RecentTab => ({
	type: "narrator",
	id,
	title: id,
	lastVisitedAt: 1,
	...fields,
});
let root: Root;
let result: ReturnType<typeof useRecentTabsDrag>;
let options: UseRecentTabsDragOptions;
let restore: () => void;
const spies: { mockRestore: () => void }[] = [];
const subscriptions: (() => void)[] = [];
function render() {
	flushSync(() => root.render(createElement(StableHarness)));
}
function start(id = "narrator:a", x = 50, y = 15) {
	flushSync(() =>
		result.onDragStart({
			active: { id },
			activatorEvent: { clientX: x, clientY: y },
		} as unknown as DragStartEvent),
	);
}
function end(deltaY = 70, deltaX = 0) {
	let promise: Promise<void> | undefined;
	flushSync(() => {
		promise = result.onDragEnd({ delta: { x: deltaX, y: deltaY } } as DragEndEvent);
	});
	return promise as Promise<void>;
}
beforeEach(() => {
	const { window } = parseHTML(
		'<html><body><div id="root"></div><nav data-auto-scroll-gate><div id="list"></div></nav><main></main></body></html>',
	);
	const storage = new Map<string, string>();
	const values = {
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		requestAnimationFrame: () => 1,
		cancelAnimationFrame: () => {},
		IS_REACT_ACT_ENVIRONMENT: false,
	};
	const old = new Map(
		Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	for (const [key, value] of Object.entries(values))
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	restore = () => {
		for (const [key, descriptor] of old) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	const list = window.document.getElementById("list") as unknown as HTMLElement;
	list.getBoundingClientRect = () => ({
		left: 0,
		right: 200,
		top: 0,
		bottom: 100,
		height: 100,
		width: 200,
		x: 0,
		y: 0,
		toJSON() {},
	});
	for (const [index, id] of ["a", "b", "c"].entries()) {
		const row = window.document.createElement("div");
		row.dataset.tabSortId = `narrator:${id}`;
		row.getBoundingClientRect = () => ({
			...list.getBoundingClientRect(),
			top: index * 30,
			bottom: index * 30 + 30,
			height: 30,
		});
		list.append(row);
	}
	root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
	confirmAuthUser(setToken("fixture-auth"), "fixture-user");
	const scope = getRecentTabsScope();
	if (!scope) throw Error("Missing drag test scope");
	options = {
		scope,
		tabs: [tab("a"), tab("b"), tab("c")],
		folderOptions: { displayOf: () => "expanded", defaultPreview: 3 },
		containerRef: { current: list },
		qc: new QueryClient(),
		onError: () => {},
		newFolderTitle: "New folder",
	};
	render();
});
afterEach(async () => {
	for (const off of subscriptions.splice(0)) off();
	flushSync(() => root.unmount());
	cancelDrag();
	for (const spy of spies.splice(0)) spy.mockRestore();
	await new Promise((resolve) => setTimeout(resolve, 0));
	clearToken();
	restore();
});

it("normal clicks are untouched; cancel clears only the owned singleton and suppresses one click", () => {
	expect(result.consumeClick()).toBe(false);
	start();
	expect(getPanelDrag()?.id).toBe("a");
	let final: unknown = "unseen";
	const unsubscribe = onPanelDragEnd((state) => {
		final = state;
	});
	flushSync(() => result.onDragCancel());
	expect(final).toBeNull();
	expect(result.draggingId).toBeNull();
	expect(result.draggingRef.current).toBe(false);
	expect(result.consumeClick()).toBe(true);
	expect(result.consumeClick()).toBe(false);
	unsubscribe();
});
it("awaits a single mutation, clears drag synchronously and gates new drags during pending", async () => {
	let resolve!: (value: Awaited<ReturnType<typeof api.moveRecentTab>>) => void;
	const move = spyOn(api, "moveRecentTab").mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	spies.push(move);
	let suspended = false;
	const unsubscribe = onPanelDragEnd(() => {
		suspended = result.draggingRef.current;
	});
	start();
	const promise = end();
	expect(suspended).toBe(true);
	expect(result.draggingId).toBeNull();
	expect(result.pending).toBe(true);
	expect(move.mock.calls[0]?.slice(0, 2)).toEqual(["narrator:a", { afterKey: "narrator:c" }]);
	expect(move.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);
	expect(result.renderTabs.map((item) => item.id)).toEqual(["b", "c", "a"]);
	start("narrator:b");
	expect(result.draggingId).toBeNull();
	// Update props without remounting: optimistic projection must retain live data.
	options = {
		...options,
		tabs: options.tabs.map((item) =>
			item.id === "a" ? { ...item, title: "live", status: "running" } : item,
		),
	};
	// Harness identity must be stable across renders.
	flushSync(() => root.render(createElement(StableHarness)));
	expect(result.renderTabs.find((item) => item.id === "a")).toMatchObject({
		title: "live",
		status: "running",
	});
	resolve({ changed: true, baseRevision: 0, revision: 1, operations: [] });
	await promise;
	render();
	expect(result.pending).toBe(false);
	unsubscribe();
});
it("a late drag result cannot reorder a replacement credential's cache", async () => {
	let resolve!: (value: Awaited<ReturnType<typeof api.moveRecentTab>>) => void;
	const move = spyOn(api, "moveRecentTab").mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	spies.push(move);
	start();
	const submitted = end();
	const oldKey = recentTabsSectionQueryKey(options.scope, "work");
	const before = {
		pages: [{ items: options.tabs, revision: 1, hasMore: false }],
		pageParams: [undefined],
	};
	options.qc.setQueryData(oldKey, before);
	confirmAuthUser(setToken("fixture-auth-rotated"), "fixture-user");
	const replacement = getRecentTabsScope();
	if (!replacement) throw Error("Missing replacement scope");
	const nextKey = recentTabsSectionQueryKey(replacement, "work");
	options.qc.setQueryData(nextKey, before);
	resolve({
		changed: true,
		baseRevision: 1,
		revision: 2,
		operations: [{ type: "remove", key: "narrator:a" }],
	});
	await submitted;
	expect(options.qc.getQueryData(oldKey)).toBe(before);
	expect(options.qc.getQueryData(nextKey)).toBe(before);
});
function StableHarness() {
	result = useRecentTabsDrag(options);
	return null;
}
it("outside release only notifies panels, never sorts", async () => {
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	start();
	await end(0, 300);
	expect(move).not.toHaveBeenCalled();
	expect(result.pending).toBe(false);
	expect(getPanelDrag()).toBeNull();
});
it("a team row bridges its coordinator as a narrator and does not reorder outside", async () => {
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	options = {
		...options,
		tabs: [
			tab("coordinator", { type: "team", title: "Release crew", projectId: "project" }),
			...options.tabs,
		],
	};
	render();
	start("team:coordinator");
	expect(getPanelDrag()).toMatchObject({
		id: "coordinator",
		title: "Release crew",
		subjectKind: "narrator",
	});
	await end(0, 300);
	expect(move).not.toHaveBeenCalled();
	expect(getPanelDrag()).toBeNull();
});
it("source removal and grouping changes cancel, while unmount does not cancel another owner", () => {
	start();
	options = { ...options, tabs: options.tabs.filter((item) => item.id !== "a") };
	flushSync(() => root.render(createElement(StableHarness)));
	expect(getPanelDrag()).toBeNull();
	start("narrator:b");
	startDragManual("other", "other", 400, 50);
	flushSync(() => root.unmount());
	expect(getPanelDrag()?.id).toBe("other");
});
it("scopes measurement and autoscroll to sidebar geometry", () => {
	expect(result.measureRows()).toHaveLength(3);
	const main = document.querySelector("main") as HTMLElement;
	expect(result.autoScrollOptions.canScroll(main)).toBe(false);
	expect(result.autoScrollOptions.canScroll(document.body)).toBe(false);
	start();
	flushSync(() => result.onDragMove({ delta: { x: 300, y: 0 } } as DragEndEvent));
	expect(result.autoScrollOptions.canScroll(options.containerRef.current as HTMLElement)).toBe(
		false,
	);
});

it("uses captured release coordinates instead of scroll-adjusted sensor delta", async () => {
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	start();
	const event = document.createEvent("Event");
	event.initEvent("mouseup", true, true);
	Object.assign(event, { clientX: 350, clientY: 80 });
	document.dispatchEvent(event);
	await end(70);
	expect(move).not.toHaveBeenCalled();
});
it("a source that changes folder mid-drag cancels rather than reinterpreting the drag", () => {
	start();
	options = {
		...options,
		tabs: [
			tab("F", { type: "folder" }),
			...options.tabs.map((item) => (item.id === "a" ? { ...item, folderId: "F" } : item)),
		],
	};
	render();
	expect(result.draggingRef.current).toBe(false);
	render();
	expect(result.draggingId).toBeNull();
	expect(getPanelDrag()).toBeNull();
});
it("reports mutation failure, refreshes authority and always releases pending", async () => {
	let errors = 0;
	options = {
		...options,
		onError: () => {
			errors++;
		},
	};
	render();
	const move = spyOn(api, "moveRecentTab").mockRejectedValue(new Error("rejected"));
	spies.push(move);
	start();
	await end();
	render();
	expect(errors).toBe(1);
	expect(result.pending).toBe(false);
	expect(result.renderTabs).toBe(options.tabs);
});
it("dropping onto the middle of a tab creates a folder instead of moving", async () => {
	let resolve!: (value: Awaited<ReturnType<typeof api.createRecentTabFolder>>) => void;
	const create = spyOn(api, "createRecentTabFolder").mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	const move = spyOn(api, "moveRecentTab");
	spies.push(create, move);
	// a starts at y=15; +60 lands on the middle of c (60-90).
	start();
	const promise = end(60);
	expect(create.mock.calls[0]?.[0]).toEqual({
		targetKey: "narrator:c",
		sourceKey: "narrator:a",
		title: "New folder",
	});
	expect(create.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
	expect(move).not.toHaveBeenCalled();
	expect(result.pending).toBe(true);
	resolve({ changed: true, baseRevision: 0, revision: 1, operations: [], folderId: "F" });
	await promise;
	render();
	expect(result.pending).toBe(false);
});

it("dropping on a folder member's slot sends the membership with the anchor", async () => {
	options = {
		...options,
		tabs: [tab("a"), tab("F", { type: "folder" }), tab("m", { folderId: "F" })],
	};
	const list = options.containerRef.current as HTMLElement;
	list.replaceChildren();
	for (const [index, key] of ["narrator:a", "folder:F", "narrator:m"].entries()) {
		const row = document.createElement("div");
		row.dataset.tabSortId = key;
		row.getBoundingClientRect = () => ({
			...list.getBoundingClientRect(),
			top: index * 30,
			bottom: index * 30 + 30,
			height: 30,
		});
		list.append(row);
	}
	render();
	const move = spyOn(api, "moveRecentTab").mockResolvedValue({
		changed: true,
		baseRevision: 0,
		revision: 1,
		operations: [],
	});
	spies.push(move);
	// From y=15 to y=85: the lower half of member m.
	start();
	await end(70);
	expect(move.mock.calls[0]?.slice(0, 2)).toEqual([
		"narrator:a",
		{ afterKey: "narrator:m", folderId: "F" },
	]);
});

function dispatchMouse(type: string, fields: Record<string, number>) {
	const event = document.createEvent("Event");
	event.initEvent(type, true, true);
	Object.assign(event, fields);
	document.dispatchEvent(event);
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function watchOtherTargets() {
	const calls: { target: string; x: number; y: number }[] = [];
	for (const target of ["page", "dock", "topology", "composer"] as const) {
		subscriptions.push(
			registerPanelDropTarget({
				id: `other:${target}`,
				priority: PANEL_DROP_PRIORITY[target],
				hitTest: (state) =>
					(target === "composer" || target === "topology") && state.subjectKind !== "narrator"
						? null
						: { x: state.x, y: state.y },
				onDrop: (_state, hit) => calls.push({ target, ...hit }),
			}),
		);
	}
	return calls;
}

it("an in-sidebar no-op is consumed, not cancelled or passed to composer/dock/page", async () => {
	const calls = watchOtherTargets();
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	options = { ...options, tabs: [tab("a")] };
	const list = options.containerRef.current as HTMLElement;
	for (const row of [...list.querySelectorAll("[data-tab-sort-id]")].slice(1)) row.remove();
	render();
	let final: unknown = "unseen";
	subscriptions.push(
		onPanelDragEnd((state) => {
			final = state;
		}),
	);
	start();
	await end(0);
	expect(final).toMatchObject({ id: "a", x: 50, y: 15 });
	expect(calls).toEqual([]);
	expect(move).not.toHaveBeenCalled();
	expect(result.draggingId).toBeNull();
});

it("@dnd-kit release outside the sidebar reaches one composer hit with actual mouseup coordinates", async () => {
	const calls = watchOtherTargets();
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	start();
	// No HTML5 drop is dispatched. The captured release, not dnd-kit's stale delta, wins.
	dispatchMouse("mouseup", { clientX: 350, clientY: 80, buttons: 0 });
	await end(0, 0);
	expect(calls).toEqual([{ target: "composer", x: 350, y: 80 }]);
	expect(move).not.toHaveBeenCalled();
	expect(result.draggingRef.current).toBe(false);
	expect(getPanelDrag()).toBeNull();
});

it.each([
	{ type: "narrator" as const, narratorId: undefined, expected: "a" },
	{ type: "subagent" as const, narratorId: "stable-subagent", expected: "stable-subagent" },
	{ type: "subagent" as const, narratorId: undefined, expected: "a" },
])("$type with narratorId=$narratorId reaches a strict narrator consumer by stable identity", async ({
	type,
	narratorId,
	expected,
}) => {
	options = { ...options, tabs: [tab("a", { type, narratorId }), tab("b"), tab("c")] };
	render();
	const references: string[] = [];
	subscriptions.push(
		registerPanelDropTarget({
			id: "strict-composer",
			priority: PANEL_DROP_PRIORITY.composer,
			hitTest: (state) => (state.subjectKind === "narrator" ? { narratorId: state.id } : null),
			onDrop: (_state, hit) => references.push(hit.narratorId),
		}),
	);
	start(`${type}:a`);
	expect(getPanelDrag()).toMatchObject({ id: expected, subjectKind: "narrator" });
	await end(0, 300);
	expect(references).toEqual([expected]);
	expect(getPanelDrag()).toBeNull();
});

it("subagent sorting keeps its tab key while global references use its narrator identity", async () => {
	options = {
		...options,
		tabs: [tab("a", { type: "subagent", narratorId: "stable-subagent" }), tab("b"), tab("c")],
	};
	const row = options.containerRef.current?.querySelector<HTMLElement>("[data-tab-sort-id]");
	if (!row) throw new Error("missing subagent row");
	row.dataset.tabSortId = "subagent:a";
	render();
	const lower = watchOtherTargets();
	const move = spyOn(api, "moveRecentTab").mockResolvedValue({
		changed: true,
		baseRevision: 0,
		revision: 1,
		operations: [],
	});
	spies.push(move);
	start("subagent:a");
	expect(getPanelDrag()).toMatchObject({ id: "stable-subagent", subjectKind: "narrator" });
	await end();
	expect(move.mock.calls[0]?.slice(0, 2)).toEqual(["subagent:a", { afterKey: "narrator:c" }]);
	expect(lower).toEqual([]);
});

it("an internal mutation and an external sidebar receiver cannot both consume one release", async () => {
	const external: unknown[] = [];
	function CombinedHarness() {
		result = useRecentTabsDrag(options);
		useRecentTabExternalDrop({
			containerRef: options.containerRef,
			enabled: true,
			suspended: result.draggingId !== null,
			suspendedRef: result.draggingRef,
			measureRows: result.measureRows,
			sourceFor: (id) => ({ key: `narrator:${id}`, kind: "tab", pinned: false, canNest: true }),
			onDrop: (drop) => external.push(drop),
		});
		return null;
	}
	flushSync(() => root.render(createElement(CombinedHarness)));
	const calls = watchOtherTargets();
	const move = spyOn(api, "moveRecentTab").mockResolvedValue({
		changed: true,
		baseRevision: 0,
		revision: 1,
		operations: [],
	});
	spies.push(move);
	start();
	await end();
	expect(move).toHaveBeenCalledTimes(1);
	expect(external).toEqual([]);
	expect(calls).toEqual([]);
});

it("a project sorts locally but is never bridged as a narrator reference", async () => {
	const calls = watchOtherTargets();
	options = {
		...options,
		tabs: [tab("a", { type: "project", narratorId: "not-a-session" }), tab("b"), tab("c")],
	};
	const row = options.containerRef.current?.querySelector<HTMLElement>("[data-tab-sort-id]");
	if (!row) throw new Error("missing project row");
	row.dataset.tabSortId = "project:a";
	render();
	const move = spyOn(api, "moveRecentTab").mockResolvedValue({
		changed: true,
		baseRevision: 0,
		revision: 1,
		operations: [],
	});
	spies.push(move);
	start("project:a");
	expect(getPanelDrag()).toBeNull();
	await end();
	expect(move.mock.calls[0]?.slice(0, 2)).toEqual(["project:a", { afterKey: "narrator:c" }]);
	expect(calls).toEqual([]);
});

it("a replaced global drag is neither completed nor reinterpreted as a local reorder", async () => {
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	start();
	startDragManual("other", "Other owner", 400, 80);
	await end();
	expect(move).not.toHaveBeenCalled();
	expect(getPanelDrag()?.id).toBe("other");
});

it("a release @dnd-kit never reports (quick click/double click) still ends the drag", async () => {
	let final: unknown = "unseen";
	const unsubscribe = onPanelDragEnd((state) => {
		final = state;
	});
	start();
	expect(getPanelDrag()?.id).toBe("a");
	dispatchMouse("mouseup", { clientX: 50, clientY: 20, buttons: 0 });
	await tick();
	render();
	expect(final).toBeNull();
	expect(getPanelDrag()).toBeNull();
	expect(result.draggingId).toBeNull();
	expect(result.draggingRef.current).toBe(false);
	unsubscribe();
});
it("a buttonless move after a missed release also ends the drag", async () => {
	start();
	dispatchMouse("mousemove", { clientX: 60, clientY: 20, buttons: 1 });
	await tick();
	expect(getPanelDrag()?.id).toBe("a");
	dispatchMouse("mousemove", { clientX: 400, clientY: 20, buttons: 0 });
	await tick();
	render();
	expect(getPanelDrag()).toBeNull();
	expect(result.draggingId).toBeNull();
});
it("a normal drop is not cancelled by the release watchdog", async () => {
	const move = spyOn(api, "moveRecentTab").mockResolvedValue({
		changed: true,
		baseRevision: 0,
		revision: 1,
		operations: [],
	});
	spies.push(move);
	start();
	dispatchMouse("mouseup", { clientX: 50, clientY: 85, buttons: 0 });
	await end(70);
	await tick();
	expect(move).toHaveBeenCalledTimes(1);
});

/** 用给定的 sort id 重建列表行：每行 30px 高，从 0 起排；容器矩形随之变高。 */
function setRows(keys: string[]) {
	const list = options.containerRef.current as HTMLElement;
	list.replaceChildren();
	list.getBoundingClientRect = () => ({
		left: 0,
		right: 200,
		top: 0,
		bottom: keys.length * 30,
		height: keys.length * 30,
		width: 200,
		x: 0,
		y: 0,
		toJSON() {},
	});
	for (const [index, key] of keys.entries()) {
		const row = document.createElement("div");
		row.dataset.tabSortId = key;
		row.getBoundingClientRect = () => ({
			...list.getBoundingClientRect(),
			top: index * 30,
			bottom: index * 30 + 30,
			height: 30,
		});
		list.append(row);
	}
}

const stash = (id: string, fields: Partial<RecentTab> = {}): RecentTab =>
	tab(id, { type: "stash", title: id, ...fields });

/** 一级容器 s1 装 member 与 other；loose 在顶层。DOM 顺序与模型渲染顺序一致。 */
const containerScenario = () => {
	options = {
		...options,
		tabs: [
			stash("s1"),
			tab("member", { stashId: "s1" }),
			tab("other", { stashId: "s1" }),
			tab("loose"),
		],
	};
	setRows(["stash:s1", "narrator:member", "narrator:other", "narrator:loose"]);
	render();
};

it("归属变更走 applyMembership，只提交一次、不提交排序、并在成功后刷新权威窗口", async () => {
	const applied: unknown[] = [];
	let resolve!: () => void;
	options = {
		...options,
		applyMembership: (action) => {
			applied.push(action);
			return new Promise<void>((done) => {
				resolve = done;
			});
		},
	};
	const move = spyOn(api, "moveRecentTab");
	const directory = spyOn(api, "setRecentTabDirectoryOrder");
	spies.push(move, directory);
	containerScenario();
	// 一级容器块 = 表头 + 两个成员（0–120），边缘带各 30：y=45 落在中部 = 收进这个容器。
	start("narrator:loose", 50, 45);
	const promise = end(0);
	expect(applied).toEqual([{ kind: "stash", sourceKey: "narrator:loose", stashId: "s1" }]);
	expect(result.pending).toBe(true);
	expect(move).not.toHaveBeenCalled();
	expect(directory).not.toHaveBeenCalled();
	resolve();
	await promise;
	render();
	expect(result.pending).toBe(false);
	expect(applied).toHaveLength(1);
});

it("容器成员拖回顶层提交 stashId 为 null，不产生任何插入位置", async () => {
	const applied: unknown[] = [];
	options = {
		...options,
		applyMembership: async (action) => {
			applied.push(action);
		},
	};
	containerScenario();
	// 从容器块里起手（45），释放到块外的顶层行（45+55=100）→ 移出容器。
	start("narrator:member", 50, 45);
	await end(55);
	render();
	expect(applied).toEqual([{ kind: "stash", sourceKey: "narrator:member", stashId: null }]);
	expect(result.pending).toBe(false);
});

it("工作区成员落到工作区表头被拒：不提交、不报错、不退化成排序", async () => {
	const applied: unknown[] = [];
	let errors = 0;
	options = {
		...options,
		onError: () => {
			errors++;
		},
		applyMembership: async (action) => {
			applied.push(action);
		},
		tabs: [tab("w", { type: "workspace" }), tab("m", { workspaceId: "w" }), tab("loose")],
	};
	setRows(["workspace:w", "narrator:m", "narrator:loose"]);
	render();
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	// 工作表头块（0–60）的中部 = 「加入这个工作区」，成员这么做要被判 workspace_member。
	start("narrator:m", 50, 35);
	await end(0);
	render();
	expect(applied).toEqual([]);
	expect(move).not.toHaveBeenCalled();
	expect(errors).toBe(0);
	expect(result.pending).toBe(false);
});

it("普通会话加入工作区提交 workspace 动作", async () => {
	const applied: unknown[] = [];
	options = {
		...options,
		applyMembership: async (action) => {
			applied.push(action);
		},
		tabs: [tab("w", { type: "workspace" }), tab("loose")],
	};
	setRows(["workspace:w", "narrator:loose"]);
	render();
	start("narrator:loose", 50, 15);
	await end(0);
	render();
	expect(applied).toEqual([{ kind: "workspace", sourceKey: "narrator:loose", workspaceId: "w" }]);
	expect(result.pending).toBe(false);
});

it("归属提交失败：报一次错、pending 释放、权威数据收敛", async () => {
	let errors = 0;
	options = {
		...options,
		onError: () => {
			errors++;
		},
		applyMembership: () => Promise.reject(new Error("rejected")),
	};
	containerScenario();
	start("narrator:loose", 50, 15);
	await end(0);
	render();
	expect(errors).toBe(1);
	expect(result.pending).toBe(false);
	expect(result.renderTabs).toBe(options.tabs);
});

it("宿主没有接线 applyMembership 时静默跳过，不报错也不排序", async () => {
	let errors = 0;
	options = {
		...options,
		applyMembership: undefined,
		onError: () => {
			errors++;
		},
	};
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	containerScenario();
	// 中部命中确实是一次归属意图，但宿主没接线 → 什么都不做（不退化成排序、也不报错）。
	start("narrator:loose", 50, 45);
	await end(0);
	render();
	expect(move).not.toHaveBeenCalled();
	expect(errors).toBe(0);
	expect(result.pending).toBe(false);
});

it("归属提交超时后释放 pending 并报错，不会一直锁住拖拽", async () => {
	jest.useFakeTimers();
	try {
		let errors = 0;
		options = {
			...options,
			onError: () => {
				errors++;
			},
			applyMembership: () => new Promise<void>(() => {}),
		};
		containerScenario();
		start("narrator:loose", 50, 15);
		const promise = end(0);
		expect(result.pending).toBe(true);
		jest.advanceTimersByTime(120_000);
		await promise;
		render();
		expect(errors).toBe(1);
		expect(result.pending).toBe(false);
	} finally {
		jest.useRealTimers();
	}
});

it("拖动中归属变化会取消手势，不按新归属兑现半个动作", () => {
	const applied: unknown[] = [];
	options = {
		...options,
		applyMembership: async (action) => {
			applied.push(action);
		},
	};
	containerScenario();
	start("narrator:loose", 50, 15);
	// 同一次手势期间这一行已经在别处（WS 广播或另一次收敛）。
	options = {
		...options,
		tabs: options.tabs.map((item) => (item.id === "loose" ? { ...item, stashId: "s1" } : item)),
	};
	render();
	expect(result.draggingRef.current).toBe(false);
	// 取消会同步清掉 ref，状态要等这一帧渲染完才可见。
	render();
	expect(result.draggingId).toBeNull();
	expect(applied).toEqual([]);
});

it("指示器暴露内部命中与拒绝态，自动聚合组不是容器", () => {
	options = {
		...options,
		groupingEnabled: true,
		tabs: [
			// 置顶行永远排在聚合组之前，也就落在组外——它指向组块中部才是「放进这个目录」。
			tab("outside", { pinned: true, subtitle: "/repo" }),
			tab("a", { subtitle: "/repo" }),
			tab("b", { subtitle: "/repo" }),
		],
		directoryCollapsedByPath: new Map([["/repo", false]]),
	};
	setRows(["narrator:outside", "dir:/repo", "narrator:a", "narrator:b"]);
	render();
	const move = spyOn(api, "moveRecentTab");
	spies.push(move);
	// 组块（30–120）中部 = 「放进这个目录」，自动聚合不是容器 → 可判定的拒绝。
	start("narrator:outside", 50, 75);
	flushSync(() => result.onDragMove({ delta: { x: 0, y: 0 } } as DragEndEvent));
	expect(result.indicator?.internalTarget).toEqual({
		kind: "group",
		groupKind: "directory",
		groupKey: "/repo",
	});
	expect(result.indicator?.rejection).toBe("not_container");
	// 画得出来的那一份没有线也没有框，不会承诺一件不会发生的事。
	expect(result.indicator?.target).toEqual({ kind: "empty" });
	flushSync(() => result.onDragCancel());
});
