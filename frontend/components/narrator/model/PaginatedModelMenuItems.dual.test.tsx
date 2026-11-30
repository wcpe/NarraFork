/**
 * 分页版模型菜单的双栏集成验证。
 *
 * 只测 `PaginatedSourceBrowser` 不够：它证明"渲染对了"，但证明不了
 * `PaginatedModelMenuItems` 真的把数据接进了双栏——模式切换、auto 列表查询、
 * 聚焦模型的来源查询，任何一环接错，双栏都是空的。
 *
 * 这里 mock `useModelOptions`（菜单唯一的数据来源），直接喂构造数据，
 * 因此不需要实例里配置任何真实供应商。
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider, Menu } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import narratorLocale from "../../../locales/en/narrator.json";

// --- 浏览器环境 ---
const globals = globalThis as unknown as {
	document?: unknown;
	window?: unknown;
	IS_REACT_ACT_ENVIRONMENT?: boolean;
};
const { window } = parseHTML("<!doctype html><html><body></body></html>");
globals.document = window.document;
globals.window = window;
globals.IS_REACT_ACT_ENVIRONMENT = true;
if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
	(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
const env = globalThis as unknown as {
	requestAnimationFrame?: (cb: (t: number) => void) => number;
	cancelAnimationFrame?: (id: number) => void;
	localStorage?: unknown;
};
if (!env.requestAnimationFrame) {
	const frames = new Map<number, (t: number) => void>();
	let next = 0;
	env.requestAnimationFrame = (cb) => {
		const id = ++next;
		frames.set(id, cb);
		return id;
	};
	env.cancelAnimationFrame = (id: number) => {
		frames.delete(id);
	};
}

// --- 构造数据 ---
const AUTO_ITEMS = [
	{ value: "auto:deepseek", label: "DeepSeek", provider: "magpie", modelId: "deepseek", sourceCount: 2 },
	{ value: "auto:gpt", label: "GPT", provider: "magpie", modelId: "gpt", sourceCount: 1 },
];
const SOURCE_ITEMS = [
	{ value: "magpie:deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "magpie", available: true },
	{ value: "nustarapi:deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "nustarapi", available: true },
];

/** 记录每次查询的入参，用来断言"双栏确实请求了来源"。 */
let queries: Array<{ scope?: string; sourceModelId?: string }> = [];

// mock 必须在被测组件导入之前（组件静态导入会被提升）。
mock.module("../../../hooks/useModelCatalog", () => ({
	useModelOptions: (input: { scope?: string; sourceModelId?: string }, enabled: boolean) => {
		if (enabled) queries.push({ scope: input.scope, sourceModelId: input.sourceModelId });
		const items = input.sourceModelId ? SOURCE_ITEMS : input.scope === "auto" ? AUTO_ITEMS : AUTO_ITEMS;
		return {
			data: { revision: "r1", items, nextCursor: null, hasMore: false },
			isFetching: false,
			error: null,
			refetch: () => {},
		};
	},
}));

const { PaginatedModelMenuItems } = await import("./PaginatedModelMenuItems");

let instance: i18n;
let container: HTMLElement;
let root: Root;
let selected: string[] = [];
let mode: "model" | "provider" = "model";

beforeEach(async () => {
	queries = [];
	selected = [];
	instance = i18next.createInstance();
	await instance.use(initReactI18next).init({
		lng: "en",
		fallbackLng: "en",
		resources: { en: { narrator: narratorLocale, common: { loading: "Loading", back: "Back", retry: "Retry" } } },
		interpolation: { escapeValue: false },
	});
	env.localStorage = {
		getItem: (key: string) => (key === "narrafork_model_menu_mode" ? mode : null),
		setItem: (_k: string, v: string) => {
			mode = v as "model" | "provider";
		},
		removeItem: () => {},
		clear: () => {},
	};
	container = window.document.createElement("div") as unknown as HTMLElement;
	window.document.body.appendChild(container as never);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove?.();
});

function visibleText(): string {
	const clone = (container as unknown as { cloneNode: (d: boolean) => HTMLElement }).cloneNode(true);
	for (const style of Array.from(clone.querySelectorAll("style"))) style.remove();
	return clone.textContent ?? "";
}

async function render() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	await act(async () => {
		root.render(
			<QueryClientProvider client={qc}>
				<MantineProvider env="test">
					<I18nextProvider i18n={instance}>
						<Menu opened>
							<Menu.Dropdown>
								<PaginatedModelMenuItems
									opened
									currentModel="auto:deepseek"
									onSelect={(value) => selected.push(value)}
								/>
							</Menu.Dropdown>
						</Menu>
					</I18nextProvider>
				</MantineProvider>
			</QueryClientProvider>,
		);
	});
}

describe("PaginatedModelMenuItems 双栏集成", () => {
	test("mode=model 时渲染双栏，右栏列出具体供应商", async () => {
		mode = "model";
		await render();
		const text = visibleText();

		// 左列
		expect(text).toContain("DeepSeek");
		expect(text).toContain("GPT");
		// 右栏标题 + 两个供应商 —— 这正是"看不出哪个供应商"要解决的
		expect(text).toContain("Sources of");
		expect(text).toContain("magpie");
		expect(text).toContain("nustarapi");
	});

	test("双栏确实发起了来源查询（不只是渲染假数据）", async () => {
		mode = "model";
		await render();
		// 组件应分别请求 auto 列表与聚焦模型的来源
		expect(queries.some((q) => q.scope === "auto")).toBe(true);
		expect(queries.some((q) => q.sourceModelId === "deepseek")).toBe(true);
	});

	test("切到 provider 模式后回到扁平列表，不再请求来源", async () => {
		mode = "model";
		await render();
		queries = [];

		// 点「Providers」按钮
		const btn = Array.from(container.querySelectorAll("button")).find(
			(el) => (el.textContent ?? "").trim() === "Providers",
		);
		expect(btn).toBeDefined();
		await act(async () => btn?.click());
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});

		expect(visibleText()).not.toContain("Sources of");
		// provider 模式不应再查具体来源
		expect(queries.some((q) => q.sourceModelId)).toBe(false);
	});

	test("默认进入双栏（首次使用即可看到供应商）", async () => {
		// localStorage 里没有任何记录 = 首次使用，应当直接进双栏。
		env.localStorage = {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
			clear: () => {},
		};
		await render();
		const text = visibleText();
		expect(text).toContain("Sources of");
		expect(text).toContain("nustarapi");
	});

	test("明确选过「供应商」后，下次打开保持单栏", async () => {
		// 用户主动切到单栏是明确意愿，不能被默认值覆盖。
		mode = "provider";
		await render();
		expect(visibleText()).not.toContain("Sources of");
	});
});