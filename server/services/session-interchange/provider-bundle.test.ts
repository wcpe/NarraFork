import { describe, expect, test } from "bun:test";
import {
	buildProviderBundle,
	PROVIDER_BUNDLE_FORMAT,
	parseProviderBundle,
	planProviderImport,
} from "./provider-bundle";

describe("buildProviderBundle", () => {
	test("blanks api keys unless secrets were requested", () => {
		// The settings singleton is what the builder reads; stub the lists on it for
		// this test so the assertions do not depend on the developer's own config.
		const { settings } = require("../../lib/settings") as {
			settings: Record<string, unknown>;
		};
		const saved = {
			custom: settings.customApiProviders,
			openai: settings.openaiProviders,
		};
		settings.customApiProviders = [
			{ id: "p1", name: "One", prefix: "one", apiKey: "sk-live-1", baseUrl: "https://x" },
		];
		settings.openaiProviders = [];
		try {
			const redacted = buildProviderBundle({ includeSecrets: false });
			expect(redacted.secrets).toBe("omitted");
			expect(redacted.providers[0]?.config.apiKey).toBe("");

			const full = buildProviderBundle({ includeSecrets: true });
			expect(full.secrets).toBe("included");
			expect(full.providers[0]?.config.apiKey).toBe("sk-live-1");
		} finally {
			settings.customApiProviders = saved.custom;
			settings.openaiProviders = saved.openai;
		}
	});

	test("limits to the requested ids when given", () => {
		const { settings } = require("../../lib/settings") as {
			settings: Record<string, unknown>;
		};
		const saved = settings.customApiProviders;
		settings.customApiProviders = [
			{ id: "keep-me", name: "A", prefix: "a", apiKey: "", baseUrl: "" },
			{ id: "drop-me", name: "B", prefix: "b", apiKey: "", baseUrl: "" },
		];
		try {
			const bundle = buildProviderBundle({ includeSecrets: false, providerIds: ["keep-me"] });
			expect(bundle.providers.map((p) => p.config.id)).toEqual(["keep-me"]);
		} finally {
			settings.customApiProviders = saved;
		}
	});
});

describe("parseProviderBundle", () => {
	test("rejects a foreign document instead of importing nothing silently", () => {
		expect(() => parseProviderBundle({ format: "narrafork-session" })).toThrow(
			/Not a NarraFork provider bundle/,
		);
	});

	test("rejects a newer version", () => {
		expect(() =>
			parseProviderBundle({
				format: PROVIDER_BUNDLE_FORMAT,
				version: 99,
				providers: [],
			}),
		).toThrow(/not supported/);
	});

	test("rejects an unknown provider kind", () => {
		expect(() =>
			parseProviderBundle({
				format: PROVIDER_BUNDLE_FORMAT,
				version: 1,
				providers: [{ kind: "mystery", config: { id: "x" } }],
			}),
		).toThrow(/unknown kind/);
	});

	test("treats a missing secrets marker as omitted, never as included", () => {
		const bundle = parseProviderBundle({
			format: PROVIDER_BUNDLE_FORMAT,
			version: 1,
			providers: [],
		});
		expect(bundle.secrets).toBe("omitted");
	});
});

describe("planProviderImport", () => {
	test("adds new providers and keeps an existing live credential", () => {
		const bundle = parseProviderBundle({
			format: PROVIDER_BUNDLE_FORMAT,
			version: 1,
			secrets: "omitted",
			providers: [
				{ kind: "custom", config: { id: "new-one", name: "New", apiKey: "" } },
				{ kind: "custom", config: { id: "existing", name: "Renamed", apiKey: "" } },
			],
		});
		const plan = planProviderImport(bundle, {
			custom: [{ id: "existing", apiKey: "sk-live" }],
			openai: [],
			anthropic: [],
			gemini: [],
			nug: [],
		});
		expect(plan.added).toBe(1);
		expect(plan.updated).toBe(1);
		const custom = plan.patch.customProviders as Array<{
			id: string;
			apiKey: string;
			name: string;
		}>;
		const existing = custom.find((p) => p.id === "existing");
		// The file wins on everything except the credential it does not carry.
		expect(existing?.name).toBe("Renamed");
		expect(existing?.apiKey).toBe("sk-live");
		expect(custom.find((p) => p.id === "new-one")).toBeTruthy();
	});

	test("takes the bundled credential when the live one is empty", () => {
		const bundle = parseProviderBundle({
			format: PROVIDER_BUNDLE_FORMAT,
			version: 1,
			secrets: "included",
			providers: [{ kind: "custom", config: { id: "p", apiKey: "sk-from-file" } }],
		});
		const plan = planProviderImport(bundle, {
			custom: [{ id: "p", apiKey: "" }],
			openai: [],
			anthropic: [],
			gemini: [],
			nug: [],
		});
		const custom = plan.patch.customProviders as Array<{ id: string; apiKey: string }>;
		expect(custom[0]?.apiKey).toBe("sk-from-file");
	});

	test("counts an entry without an id as skipped instead of writing a nameless provider", () => {
		const bundle = parseProviderBundle({
			format: PROVIDER_BUNDLE_FORMAT,
			version: 1,
			providers: [{ kind: "custom", config: { name: "no id" } }],
		});
		const plan = planProviderImport(bundle, {
			custom: [],
			openai: [],
			anthropic: [],
			gemini: [],
			nug: [],
		});
		expect(plan.skipped).toBe(1);
		expect(plan.added).toBe(0);
	});
});
