/**
 * NarratorForkModal.tsx — 列表页「分叉」的弹窗正文。
 *
 * 这里钉住它的两条边界：标题留空表示沿用父标题（不传 title），超过 200 字符
 * 就地拦下而不是发请求；以及切换目标时要清掉上一个目标的输入残留。
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

mock.module("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

const DOM_KEYS = [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"HTMLInputElement",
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

beforeEach(() => {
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
		HTMLInputElement: window.HTMLInputElement,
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
	container = window.document.createElement("div");
	window.document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root?.unmount());
	restoreDom?.();
	restoreDom = null;
	root = null;
	container = null;
});

function input(): HTMLInputElement {
	const node = container?.querySelector("input");
	if (!node) throw new Error("Missing title input");
	return node as HTMLInputElement;
}

function buttonByText(text: string): HTMLElement {
	const nodes = [...(container?.querySelectorAll("button") ?? [])] as HTMLElement[];
	const found = nodes.find((node) => (node.textContent ?? "").includes(text));
	if (!found) throw new Error(`Missing button: ${text}`);
	return found;
}

async function render(props: {
	narratorId: string | null;
	narratorTitle?: string | null;
	loading?: boolean;
	onClose?: () => void;
	onConfirm: (narratorId: string, title: string | undefined) => void;
}) {
	const { NarratorForkModal } = await import("./NarratorForkModal");
	await act(() =>
		root?.render(
			<MantineProvider>
				<NarratorForkModal
					narratorId={props.narratorId}
					narratorTitle={props.narratorTitle ?? null}
					loading={props.loading ?? false}
					onClose={props.onClose ?? (() => {})}
					onConfirm={props.onConfirm}
				/>
			</MantineProvider>,
		),
	);
}

describe("分叉弹窗", () => {
	test("标题留空时按「沿用父标题」提交 undefined", async () => {
		let confirmed: unknown = null;
		await render({
			narratorId: "n1",
			onConfirm: (id, title) => {
				confirmed = [id, title];
			},
		});
		await act(() => buttonByText("fork").click());
		expect(confirmed).toEqual(["n1", undefined]);
	});

	test("切换目标会清空上一个目标的输入", async () => {
		await render({ narratorId: "n1", onConfirm: () => {} });
		const node = input();
		// 受控输入的 DOM 事件在 linkedom 下不可靠，这里只确认目标切换会重置显示值。
		node.value = "残留标题";
		await render({ narratorId: "n2", onConfirm: () => {} });
		expect(input().value).toBe("");
	});

	test("取消走 onClose，不提交", async () => {
		let closed = 0;
		let calls = 0;
		await render({
			narratorId: "n1",
			onClose: () => {
				closed += 1;
			},
			onConfirm: () => {
				calls += 1;
			},
		});
		await act(() => buttonByText("cancel").click());
		expect(closed).toBe(1);
		expect(calls).toBe(0);
	});
});

describe("标题解析", () => {
	let resolveForkTitle: typeof import("./NarratorForkModal").resolveForkTitle;

	beforeEach(async () => {
		({ resolveForkTitle } = await import("./NarratorForkModal"));
	});

	test("留空或只有空白都表示沿用父标题", () => {
		expect(resolveForkTitle("")).toEqual({});
		expect(resolveForkTitle("   ")).toEqual({});
	});

	test("提交前去掉首尾空白", () => {
		expect(resolveForkTitle("  新标题  ")).toEqual({ title: "新标题" });
	});

	test("恰好 200 字符仍然接受，201 字符判为过长", () => {
		expect(resolveForkTitle("x".repeat(200))).toEqual({ title: "x".repeat(200) });
		expect(resolveForkTitle("x".repeat(201))).toEqual({ tooLong: true });
	});
});
