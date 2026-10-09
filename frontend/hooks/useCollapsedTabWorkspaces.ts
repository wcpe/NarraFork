/**
 * Per-device collapse state for the sidebar's WORKSPACE groups.
 *
 * Same storage shape and store factory as directories/models (`createCollapsedTabGroupsStore`),
 * but the DEFAULT IS THE OPPOSITE: a workspace renders EXPANDED unless the user explicitly
 * collapsed it. A workspace is a panel layout the user deliberately built and named; folding
 * it away by default would hide the very thing they asked to see, whereas a directory/model
 * group is an aggregation bucket that only earns its space when the rows inside matter.
 *
 * Context flags (`containsActive` / `containsPending`) are accepted with the same shape as the
 * directory/model hooks so a shared render path can pass them to either, and they are
 * deliberately NOT used here. Under an expanded default they carry no information — the rows
 * are already visible — and letting them override the default would turn "explicit choice
 * first, otherwise expanded" into three competing rules for a group that has no reason to
 * auto-hide in the first place. Only an explicit choice decides, exactly as an explicit
 * collapse wins over the auto-expand rules in `resolveDirectoryCollapsed`.
 */

import { useCallback, useSyncExternalStore } from "react";
import {
	type CollapsedDirectoryMap,
	createCollapsedTabGroupsStore,
	type DirectoryCollapseContext,
} from "./useCollapsedTabDirectories";

const STORAGE_KEY = "narrafork_recent_tab_workspaces";

const EMPTY: CollapsedDirectoryMap = Object.freeze({});

const workspaceStore = createCollapsedTabGroupsStore(STORAGE_KEY);

/** 损坏或非对象存储回退到没有显式选择（= 全部展开），与目录/模型共用解析逻辑。 */
export function readCollapsedWorkspaces(): CollapsedDirectoryMap {
	return workspaceStore.read();
}

/**
 * 某个工作区此刻是否渲染为收起。
 *
 * 与目录/模型相反：**没有显式选择时默认展开**。`context` 按契约接收但不参与判定，理由见
 * 文件头：默认展开下它没有可表达的信息，把它接进来只会让"未收起的工作区会被上下文自动
 * 展开"成为一条看似生效、实则不可观测的规则。
 */
export function resolveWorkspaceCollapsed(
	map: CollapsedDirectoryMap,
	workspaceId: string,
	_context: DirectoryCollapseContext = {},
): boolean {
	return map[workspaceId] ?? false;
}

/** 翻转一个工作区，结果写为显式选择。 */
export function toggleCollapsedWorkspace(
	map: CollapsedDirectoryMap,
	workspaceId: string,
	context: DirectoryCollapseContext = {},
): CollapsedDirectoryMap {
	const next = { ...map };
	next[workspaceId] = !resolveWorkspaceCollapsed(map, workspaceId, context);
	return next;
}

/**
 * 写入显式选择。
 *
 * 已经是目标状态时**原样返回同一个 map**：调用方（`expand` / `collapse`）据此跳过写入，
 * 否则每次点击/挂载都会产生一次 `setItem` 并唤醒 storage 事件订阅者。
 */
export function setCollapsedWorkspace(
	map: CollapsedDirectoryMap,
	workspaceId: string,
	collapsed: boolean,
): CollapsedDirectoryMap {
	if (map[workspaceId] === collapsed) return map;
	return { ...map, [workspaceId]: collapsed };
}

export interface UseCollapsedTabWorkspaces {
	isCollapsed: (workspaceId: string, context?: DirectoryCollapseContext) => boolean;
	toggle: (workspaceId: string, context?: DirectoryCollapseContext) => void;
	/** 显式展开：写入 false 而不是删除键，语义与面板上的展开按钮一致。 */
	expand: (workspaceId: string) => void;
	/** 显式收起：写入 true。 */
	collapse: (workspaceId: string) => void;
}

export function useCollapsedTabWorkspaces(): UseCollapsedTabWorkspaces {
	// 自己订阅而不用 `useCollapsedTabGroups`：那个封装把目录的默认折叠规则写死在
	// `isCollapsed` 里，工作区要的是同一套存储、相反的默认值。
	const map = useSyncExternalStore(workspaceStore.subscribe, workspaceStore.read, () => EMPTY);

	const isCollapsed = useCallback(
		(workspaceId: string, context?: DirectoryCollapseContext) =>
			resolveWorkspaceCollapsed(map, workspaceId, context),
		[map],
	);

	const toggle = useCallback((workspaceId: string, context?: DirectoryCollapseContext) => {
		workspaceStore.write(toggleCollapsedWorkspace(workspaceStore.read(), workspaceId, context));
	}, []);

	/** 只在真的改变了显式选择时落盘，避免无谓的写入与订阅唤醒。 */
	const setExplicit = useCallback((workspaceId: string, collapsed: boolean) => {
		const current = workspaceStore.read();
		const next = setCollapsedWorkspace(current, workspaceId, collapsed);
		if (next !== current) workspaceStore.write(next);
	}, []);

	const expand = useCallback(
		(workspaceId: string) => setExplicit(workspaceId, false),
		[setExplicit],
	);

	const collapse = useCallback(
		(workspaceId: string) => setExplicit(workspaceId, true),
		[setExplicit],
	);

	return { isCollapsed, toggle, expand, collapse };
}
