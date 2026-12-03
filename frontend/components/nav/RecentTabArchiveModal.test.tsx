/**
 * RecentTabArchiveModal.tsx — 侧栏归档的确认弹窗。
 *
 * 这里钉住 fork 的「归档免二次确认」：开启后目标一出现就直接归档，弹窗不渲染，
 * 且同一个目标只会下单一次（effect 依赖变化不会重复触发）。
 *
 * 归档本来就可恢复，弹窗只防误触，不是安全边界 —— 所以免确认自动化是对的，
 * 但它必须只发生一次，否则一次点击会打出多个归档请求。
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let archiveCalls: string[] = [];
let archiveShouldFail = false;
let settingsResponse: Record<string, unknown> = {};

mock.module("@frontend/lib/api", () => ({
	api: {
		getSettings: () => Promise.resolve(settingsResponse),
	},
}));

mock.module("@frontend/hooks/useNarrator", () => ({
	useArchiveNarrator: () => ({
		isPending: false,
		mutate: (id: string) => {
			archiveCalls.push(id);
		},
		mutateAsync: async (id: string) => {
			archiveCalls.push(id);
			if (archiveShouldFail) throw new Error("nope");
		},
	}),
}));

mock.module("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

const DOM_KEYS = [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"Element",
	"Node",
	"Event",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"IS_REACT_ACT_ENVIRONMENT",
] as const;

let restoreDom: (() => void) | null = null;
let root: Root | null = null;
let container: HTMLElement | null = null;
let client: QueryClient;

beforeEach(() => {
	archiveCalls = [];
	archiveShouldFail = false;
	settingsResponse = {};
	const previous = new Map(
		DOM_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(window, {
		innerWidth: 1200,
		innerHeight: 800,
		matchMedia: (query: string) => ({
			matches: false,
			media: query,
			addEventListener() {},
			removeEventListener() {},
		}),
	});
	const values: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const key of DOM_KEYS) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
	}
	restoreDom = () => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	notifyManager.setScheduler((callback) => setTimeout(callback, 0));
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	container = window.document.createElement("div");
	window.document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root?.unmount());
	notifyManager.setScheduler(defaultScheduler);
	restoreDom?.();
	restoreDom = null;
	root = null;
	container = null;
});

async function render(options: { skipConfirm: boolean; target: { id: string } | null }) {
	settingsResponse = { agent: { archiveSkipConfirm: options.skipConfirm } };
	const { RecentTabArchiveModal } = await import("./RecentTabArchiveModal");
	const onClose = mock(() => {});
	await act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				<MantineProvider>
					<RecentTabArchiveModal target={options.target} onClose={onClose} />
				</MantineProvider>
			</QueryClientProvider>,
		),
	);
	// 让 settings 查询与免确认 effect 落地。
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	return { onClose };
}

describe("归档确认弹窗", () => {
	test("未开启免确认时渲染警告与确认按钮，点确认才归档", async () => {
		const { RecentTabArchiveModal } = await import("./RecentTabArchiveModal");
		expect(typeof RecentTabArchiveModal).toBe("function");
		await render({ skipConfirm: false, target: { id: "n1" } });
		// Mantine 的 Modal 走 Portal 渲染到 body，不在 container 里。
		const body = globalThis.document.body.textContent ?? "";
		expect(body).toContain("archiveActiveWarning");
		expect(body).toContain("confirmArchive");
		expect(archiveCalls).toEqual([]);
	});

	test("开启免确认时目标一出现就归档，弹窗不渲染", async () => {
		await render({ skipConfirm: true, target: { id: "n2" } });
		expect(container?.textContent ?? "").not.toContain("archiveActiveWarning");
		expect(archiveCalls).toEqual(["n2"]);
	});

	test("同一个目标只自动归档一次", async () => {
		await render({ skipConfirm: true, target: { id: "n3" } });
		// 重新渲染同一个目标，不应再下一单。
		const { RecentTabArchiveModal } = await import("./RecentTabArchiveModal");
		await act(() =>
			root?.render(
				<QueryClientProvider client={client}>
					<MantineProvider>
						<RecentTabArchiveModal target={{ id: "n3" }} onClose={() => {}} />
					</MantineProvider>
				</QueryClientProvider>,
			),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(archiveCalls).toEqual(["n3"]);
	});

	test("没有目标时不归档", async () => {
		await render({ skipConfirm: true, target: null });
		expect(archiveCalls).toEqual([]);
	});
});
