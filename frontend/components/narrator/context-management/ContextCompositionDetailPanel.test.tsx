import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ContextDetailPage } from "@shared/context-composition";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/**
 * The detail panel's job is to be honest about WHAT it is showing. Three sources with
 * different trustworthiness must not look alike, and a row without a message id must
 * not pretend to be clickable — those are the behaviours these lock down.
 */

let query: Record<string, unknown>;
let jumps: string[];
let dockAvailable: boolean;
const requestMock = mock((_id: string, category: string) =>
	Promise.resolve(page({ category: category as ContextDetailPage["category"] })),
);

mock.module("react-i18next", () => ({
	useTranslation: () => ({
		// Echo keys like the sibling menu tests, but keep the interpolated values so
		// assertions can still check the numbers the row computes.
		t: (key: string, values?: Record<string, unknown>) =>
			values ? `${key}(${Object.values(values).join(",")})` : key,
	}),
}));
mock.module("@frontend/lib/api/context-composition", () => ({
	getNarratorContextDetail: requestMock,
}));
mock.module("../dock/NarratorDockContext", () => ({
	useNarratorDockContext: () =>
		dockAvailable ? { scrollToMessage: (id: string) => jumps.push(id) } : null,
}));
mock.module("@tanstack/react-query", () => ({
	useInfiniteQuery: () => query,
}));

function element({
	children,
	component,
	...props
}: {
	children?: ReactNode;
	component?: string;
	[key: string]: unknown;
}) {
	return createElement(component ?? "div", props, children);
}

mock.module("@mantine/core", () => ({
	ActionIcon: (props: Record<string, unknown>) => element({ ...props, component: "button" }),
	Alert: element,
	Badge: element,
	Box: element,
	Center: element,
	Group: element,
	Loader: element,
	ScrollArea: element,
	SegmentedControl: ({
		data,
		onChange,
	}: {
		data: Array<{ value: string; label: string }>;
		onChange: (value: string) => void;
	}) =>
		createElement(
			"div",
			null,
			data.map((item) =>
				createElement(
					"button",
					{
						type: "button",
						key: item.value,
						"data-category": item.value,
						onClick: () => onChange(item.value),
					},
					item.label,
				),
			),
		),
	Stack: element,
	Text: element,
	Tooltip: ({ children, label }: { children: ReactNode; label: string }) =>
		createElement("div", { "data-tooltip": label }, children),
	UnstyledButton: (props: Record<string, unknown>) => element({ ...props, component: "button" }),
}));

const { ContextCompositionDetailPanel } = await import("./ContextCompositionDetailPanel");

function page(overrides: Partial<ContextDetailPage> = {}): ContextDetailPage {
	return {
		category: "user",
		source: "history",
		rows: [
			{ key: "r1", category: "user", chars: 100, messageId: "m1", preview: "hello world" },
			{ key: "r2", category: "user", chars: 50, messageId: "m2", previewTruncated: true },
		],
		nextCursor: null,
		truncated: false,
		aggregateOnly: false,
		...overrides,
	};
}

function setQuery(data: ContextDetailPage | null, extra: Record<string, unknown> = {}) {
	query = {
		data: data ? { pages: [data] } : undefined,
		isFetching: false,
		isError: false,
		refetch: () => {},
		fetchNextPage: () => {},
		...extra,
	};
}

let root: Root;
let container: HTMLElement;

beforeEach(() => {
	const parsed = parseHTML("<html><body><div id='root'></div></body></html>");
	const window = parsed.window as unknown as Record<string, unknown>;
	const saved = new Map<string, unknown>();
	for (const key of [
		"window",
		"document",
		"navigator",
		"HTMLElement",
		"Node",
		"Event",
		"CustomEvent",
	]) {
		saved.set(key, (globalThis as Record<string, unknown>)[key]);
		(globalThis as Record<string, unknown>)[key] = window[key];
	}
	(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
	container = parsed.window.document.getElementById("root") as HTMLElement;
	jumps = [];
	dockAvailable = true;
	root = createRoot(container);
	return () => {
		for (const [key, value] of saved) (globalThis as Record<string, unknown>)[key] = value;
	};
});

afterEach(() => {
	act(() => root.unmount());
});

async function render(
	data: ContextDetailPage | null = page(),
	extra: Record<string, unknown> = {},
) {
	setQuery(data, extra);
	await act(() => root.render(createElement(ContextCompositionDetailPanel, { narratorId: "n" })));
}

function rows(kind = "context-detail-row") {
	return Array.from(container.querySelectorAll(`[data-testid="${kind}"]`));
}

test("行按字符数与占比显示，并有正文预览", async () => {
	await render();
	const clickable = rows();
	expect(clickable).toHaveLength(2);
	expect(container.textContent).toContain("hello world");
	// 100 of 150 characters, and 50 of 150.
	expect(container.textContent).toContain("rowChars(100,66.7)");
	expect(container.textContent).toContain("rowChars(50,33.3)");
});

test("点击行时跳转到该消息", async () => {
	await render();
	await act(() => {
		(rows()[0] as HTMLElement).click();
	});
	expect(jumps).toEqual(["m1"]);
});

test("没有 messageId 的行渲染为静态行，不可点击也不发跳转", async () => {
	await render(
		page({
			rows: [{ key: "r1", category: "system", chars: 10, messageId: null, preview: "prompt" }],
		}),
	);
	expect(rows()).toHaveLength(0);
	const staticRows = rows("context-detail-row-static");
	expect(staticRows).toHaveLength(1);
	expect(container.textContent).toContain("prompt");
});

test("缺少跳转桥接时不渲染可点行，并说明原因", async () => {
	dockAvailable = false;
	await render();
	expect(rows()).toHaveLength(0);
	const noBridge = rows("context-detail-row-no-bridge");
	expect(noBridge).toHaveLength(2);
	expect(noBridge[0]?.getAttribute("data-tooltip") ?? container.innerHTML).toContain(
		"contextComposition.detail.jumpUnavailable",
	);
});

test("三类来源各自给出不同的说明，不混为一谈", async () => {
	await render(
		page({
			source: "runtime",
			rows: [{ key: "s", category: "system", chars: 12, messageId: null }],
		}),
	);
	expect(container.querySelector('[data-testid="context-detail-runtime-notice"]')).not.toBeNull();
	expect(container.querySelector('[data-testid="context-detail-summary"]')).toBeNull();

	await render(page({ source: "request", rows: [] }));
	expect(container.querySelector('[data-testid="context-detail-request-notice"]')).not.toBeNull();

	await render(page({ source: "unavailable", rows: [], aggregateOnly: true }));
	expect(container.querySelector('[data-testid="context-detail-unavailable"]')).not.toBeNull();
	expect(container.textContent).toContain("contextComposition.detail.needsLiveSession");
});

test("历史来源但无条目时给出空态，而不是空列表", async () => {
	await render(page({ rows: [] }));
	expect(container.querySelector('[data-testid="context-detail-empty"]')).not.toBeNull();
});

test("有下一页时提供加载更多，末尾页不提供", async () => {
	await render(page({ nextCursor: "42" }));
	expect(container.querySelector('[data-testid="context-detail-more"]')).not.toBeNull();

	await render(page({ nextCursor: null }));
	expect(container.querySelector('[data-testid="context-detail-more"]')).toBeNull();
});

test("加载失败时显示错误与重试，不伪装成空列表", async () => {
	await render(null, { isError: true });
	expect(container.textContent).toContain("contextComposition.detail.error");
	expect(container.querySelector('[data-testid="context-detail-empty"]')).toBeNull();
});

test("工具行显示工具名而非分类名", async () => {
	await render(
		page({
			category: "toolCall",
			rows: [{ key: "t", category: "toolCall", chars: 30, messageId: "m", toolName: "Bash" }],
		}),
	);
	const row = rows()[0];
	expect(row?.textContent).toContain("Bash");
	// The category name still appears in the filter control, so assert against the row
	// itself rather than the whole panel.
	expect(row?.textContent).not.toContain("categories.toolCall");
});
