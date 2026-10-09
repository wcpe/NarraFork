/**
 * 工作区折叠状态的存储契约。
 *
 * 与目录/模型共用一套存储工厂，但默认值相反——这里每一条断言都在钉住这个"相反"：
 * 没有记录时是展开，只有显式收起才收起，显式展开会写回 false（不是删键），
 * 以及工作区与目录/模型三份状态互不串用。
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
	createCollapsedTabGroupsStore,
	readCollapsedDirectories,
} from "./useCollapsedTabDirectories";
import { readCollapsedModels } from "./useCollapsedTabModels";
import {
	readCollapsedWorkspaces,
	resolveWorkspaceCollapsed,
	setCollapsedWorkspace,
	toggleCollapsedWorkspace,
} from "./useCollapsedTabWorkspaces";

const WORKSPACES_KEY = "narrafork_recent_tab_workspaces";

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
function installStorage() {
	const entries = new Map<string, string>();
	const storage = {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
	};
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		writable: true,
		value: storage,
	});
	return storage;
}
afterEach(() => {
	if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("工作区折叠状态", () => {
	it("默认展开：无显式选择时不收起，上下文标记也不改变这个结论", () => {
		expect(resolveWorkspaceCollapsed({}, "ws-a")).toBe(false);
		// 与目录/模型相反：containsActive / containsPending 不会让它变成收起，
		// 也不会让一个未被显式收起的工作区"被自动展开"。
		expect(resolveWorkspaceCollapsed({}, "ws-a", { containsActive: true })).toBe(false);
		expect(resolveWorkspaceCollapsed({}, "ws-a", { containsPending: true })).toBe(false);
	});

	it("显式收起生效，且显式选择优先于任何上下文标记", () => {
		expect(resolveWorkspaceCollapsed({ "ws-a": true }, "ws-a")).toBe(true);
		expect(
			resolveWorkspaceCollapsed({ "ws-a": true }, "ws-a", {
				containsActive: true,
				containsPending: true,
			}),
		).toBe(true);
		expect(resolveWorkspaceCollapsed({ "ws-a": false }, "ws-a")).toBe(false);
	});

	it("toggle 从默认展开切到收起，再切回展开", () => {
		expect(toggleCollapsedWorkspace({}, "ws-a")).toEqual({ "ws-a": true });
		expect(toggleCollapsedWorkspace({ "ws-a": true }, "ws-a")).toEqual({ "ws-a": false });
		// 显式展开后再次 toggle 是收起，不受"默认展开"影响。
		expect(toggleCollapsedWorkspace({ "ws-a": false }, "ws-a")).toEqual({ "ws-a": true });
	});

	it("expand/collapse 写入显式选择，已是目标状态时保持同一份 map 不重写", () => {
		expect(setCollapsedWorkspace({}, "ws-a", true)).toEqual({ "ws-a": true });
		// 显式展开写 false，而不是删键：删键等于"恢复默认"，与实际语义不同。
		expect(setCollapsedWorkspace({ "ws-a": true }, "ws-a", false)).toEqual({ "ws-a": false });
		// 同值返回原引用：调用方据此跳过 localStorage 写入与 storage 事件。
		const same = { "ws-a": true };
		expect(setCollapsedWorkspace(same, "ws-a", true)).toBe(same);
		const other = { "ws-a": true };
		expect(setCollapsedWorkspace(other, "ws-b", false)).toEqual({ "ws-a": true, "ws-b": false });
		expect(setCollapsedWorkspace(other, "ws-b", false)).not.toBe(other);
	});

	it("按工作区 id 隔离，写一个不影响另一个", () => {
		const storage = installStorage();
		const store = createCollapsedTabGroupsStore(WORKSPACES_KEY);
		store.write({ "ws-a": true });
		expect(resolveWorkspaceCollapsed(store.read(), "ws-a")).toBe(true);
		expect(resolveWorkspaceCollapsed(store.read(), "ws-b")).toBe(false);

		store.write(toggleCollapsedWorkspace(store.read(), "ws-b"));
		expect(store.read()).toEqual({ "ws-a": true, "ws-b": true });
		expect(storage.getItem(WORKSPACES_KEY)).toBe(JSON.stringify({ "ws-a": true, "ws-b": true }));
	});

	it("工作区与目录、模型使用独立存储，即使标识相同也不串用", () => {
		const storage = installStorage();
		storage.setItem("narrafork_recent_tab_dirs", JSON.stringify({ "ws-a": true }));
		storage.setItem("narrafork_recent_tab_models", JSON.stringify({ "ws-a": true }));
		storage.setItem(WORKSPACES_KEY, JSON.stringify({ "ws-a": false }));
		expect(readCollapsedDirectories()).toEqual({ "ws-a": true });
		expect(readCollapsedModels()).toEqual({ "ws-a": true });
		expect(readCollapsedWorkspaces()).toEqual({ "ws-a": false });

		// 写入工作区状态不改另外两份，且同一份存储保持引用稳定（无重解析）。
		const store = createCollapsedTabGroupsStore(WORKSPACES_KEY);
		store.write({ "ws-b": true });
		expect(readCollapsedDirectories()).toEqual({ "ws-a": true });
		expect(readCollapsedModels()).toEqual({ "ws-a": true });
		expect(store.read()).toBe(store.read());
	});

	it("空存储、损坏存储与非对象存储都退回默认展开，不影响其它分组状态", () => {
		const storage = installStorage();
		expect(readCollapsedWorkspaces()).toEqual({});

		storage.setItem(WORKSPACES_KEY, "not json");
		expect(readCollapsedWorkspaces()).toEqual({});
		expect(resolveWorkspaceCollapsed(readCollapsedWorkspaces(), "ws-a")).toBe(false);

		storage.setItem(WORKSPACES_KEY, JSON.stringify(["ws-a"]));
		expect(readCollapsedWorkspaces()).toEqual({});

		// 非布尔值逐键丢弃，布尔项保留——与目录/模型同一套解析规则。
		storage.setItem(WORKSPACES_KEY, JSON.stringify({ "ws-a": true, "ws-b": "yes", "ws-c": 1 }));
		expect(readCollapsedWorkspaces()).toEqual({ "ws-a": true });
		expect(storage.getItem("narrafork_recent_tab_dirs")).toBeNull();
		expect(storage.getItem("narrafork_recent_tab_models")).toBeNull();
	});
});
