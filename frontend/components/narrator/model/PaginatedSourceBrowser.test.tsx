/**
 * 分页版模型菜单的双栏视图（纯展示组件）。
 *
 * 验证重点是「能看出是哪个供应商」：
 *   1. 左列列模型，右栏列该模型在各供应商上的具体来源；
 *   2. 点右栏选中的是带供应商前缀的具体值（`prefix:model`），不是 auto 别名。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MantineProvider, Menu } from "@mantine/core";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import narratorLocale from "../../../locales/en/narrator.json";
import { PaginatedSourceBrowser } from "./PaginatedSourceBrowser";

const globals = globalThis as unknown as {
	document?: unknown;
	window?: unknown;
	IS_REACT_ACT_ENVIRONMENT?: boolean;
};
const { window } = parseHTML("<!doctype html><html><body></body></html>");
globals.document = window.document;
globals.window = window;
globals.IS_REACT_ACT_ENVIRONMENT = true;
// ScrollArea（Mantine）依赖 ResizeObserver；测试环境没有，给个空实现。
if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
	(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
// Menu 的定位动画走 rAF 与 matchMedia；linkedom 不提供，补最小实现。
const rafGlobals = globalThis as unknown as {
	requestAnimationFrame?: (cb: (t: number) => void) => number;
	cancelAnimationFrame?: (id: number) => void;
	localStorage?: unknown;
};
if (!rafGlobals.requestAnimationFrame) {
	const frames = new Map<number, (t: number) => void>();
	let next = 0;
	rafGlobals.requestAnimationFrame = (cb) => {
		const id = ++next;
		frames.set(id, cb);
		return id;
	};
	rafGlobals.cancelAnimationFrame = (id: number) => {
		frames.delete(id);
	};
}
if (!rafGlobals.localStorage) {
	const store = new Map<string, string>();
	rafGlobals.localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
		removeItem: (key: string) => store.delete(key),
		clear: () => store.clear(),
	};
}

let instance: i18n;
beforeEach(async () => {
	instance = i18next.createInstance();
	await instance.use(initReactI18next).init({
		lng: "en",
		fallbackLng: "en",
		resources: { en: { narrator: narratorLocale } },
		interpolation: { escapeValue: false },
	});
});

let container: HTMLElement;
let root: Root;
let selected: string[] = [];

beforeEach(() => {
	selected = [];
	container = window.document.createElement("div") as unknown as HTMLElement;
	window.document.body.appendChild(container as never);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove?.();
});

const autoItems = [
	{ value: "auto:deepseek", label: "DeepSeek", provider: "magpie", modelId: "deepseek" },
	{ value: "auto:gpt", label: "GPT", provider: "magpie", modelId: "gpt" },
];

/** 只取真实可见文本，排除 Mantine 注入的 <style>。 */
function visibleText(): string {
	const clone = (container as unknown as { cloneNode: (deep: boolean) => HTMLElement }).cloneNode(true);
	for (const style of Array.from(clone.querySelectorAll("style"))) style.remove();
	return clone.textContent ?? "";
}

async function render(
	focused: string | undefined,
	sources: Array<{ value: string; label: string; provider?: string }> = [],
) {
	await act(async () => {
		root.render(
			<MantineProvider env="test">
				<I18nextProvider i18n={instance}>
					<Menu opened>
						<Menu.Dropdown>
							<PaginatedSourceBrowser
								items={autoItems}
								currentModel="auto:deepseek"
								focused={focused}
								onFocus={() => {}}
								onSelect={(value) => selected.push(value)}
								filter=""
								loading={false}
								sources={sources}
							/>
						</Menu.Dropdown>
					</Menu>
				</I18nextProvider>
			</MantineProvider>,
		);
	});
}

describe("PaginatedSourceBrowser", () => {
	test("左列列出 auto 模型", async () => {
		await render(undefined);
		const text = visibleText();
		expect(text).toContain("DeepSeek");
		expect(text).toContain("GPT");
	});

	test("右栏展示所选模型的具体供应商，点选得到带前缀的具体值", async () => {
		await render("deepseek", [
			{ value: "magpie:deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "magpie" },
			{ value: "nustarapi:deepseek-v4.1-flash", label: "deepseek-v4.1-flash", provider: "nustarapi" },
		]);
		const text = visibleText();
		// 两个供应商都要出现——这正是"不知道是哪个供应商"要解决的问题。
		expect(text).toContain("magpie");
		expect(text).toContain("nustarapi");
		// 标题指明这是哪个模型的来源。
		expect(text).toContain("Sources of DeepSeek");

		const buttons = Array.from(container.querySelectorAll("button, [role='menuitem']")) as HTMLElement[];
		const target = buttons.find((el) => (el.textContent ?? "").includes("nustarapi"));
		expect(target).toBeDefined();
		act(() => target?.click());
		expect(selected).toContain("nustarapi:deepseek-v4.1-flash");
	});

	test("该模型没有供应商时给出空态文案", async () => {
		await render("deepseek", []);
		expect(visibleText()).toContain("No provider offers this model");
	});

	test("未聚焦任何模型时提示先选模型", async () => {
		await render(undefined, []);
		expect(visibleText()).toContain("Pick a model on the left");
	});
});