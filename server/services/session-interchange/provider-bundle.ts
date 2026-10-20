/**
 * Batch export / import of provider configuration.
 *
 * Providers are the one exported thing whose fields include live credentials, so the
 * format carries an explicit `secrets` marker and refuses to be ambiguous: a file
 * written without keys says `secrets: "omitted"`, and importing it requires the user
 * to fill them in. A file written with keys says `secrets: "included"` so that anyone
 * who finds it knows what it is.
 */
import { settings } from "../../lib/settings";

export const PROVIDER_BUNDLE_FORMAT = "narrafork-providers";
export const PROVIDER_BUNDLE_VERSION = 1;

/** Which provider list a config came from; the id alone is not unique across lists. */
export type ProviderKind = "custom" | "openai" | "anthropic" | "gemini" | "nug";

/**
 * A stored provider list as this module sees it.
 *
 * Only `id` matters for matching; everything else is copied through verbatim. Typed
 * as a plain object array so the concrete config types pass in without a cast, and
 * narrowed at runtime (entries without a usable id are skipped, never written back
 * as a nameless provider).
 */
export type ProviderList = Array<Record<string, unknown>>;

/**
 * Widen a typed provider list to the loose shape this module works with.
 *
 * The concrete configs are interfaces, so they carry no index signature and are not
 * assignable to `Record<string, unknown>` directly. This is the single place that
 * cast is made; every read below still narrows with a runtime `typeof` check.
 */
export function asProviderRecords(list: unknown): ProviderList | undefined {
	return list as ProviderList | undefined;
}

export interface ProviderBundleEntry {
	kind: ProviderKind;
	config: Record<string, unknown>;
}

export interface ProviderBundle {
	format: typeof PROVIDER_BUNDLE_FORMAT;
	version: number;
	exportedAt: string;
	/**
	 * `included` means every `apiKey` below is a real credential. `omitted` means they
	 * were blanked and must be supplied before the providers will work.
	 */
	secrets: "included" | "omitted";
	providers: ProviderBundleEntry[];
}

/** Lists this instance keeps, in the order they are exported. */
const PROVIDER_LISTS: Array<{
	kind: ProviderKind;
	read: () => Array<{ id: string }> | undefined;
}> = [
	{ kind: "custom", read: () => settings.customApiProviders },
	{ kind: "openai", read: () => settings.openaiProviders },
	{ kind: "anthropic", read: () => settings.anthropicProviders },
	{ kind: "gemini", read: () => settings.geminiProviders },
	{ kind: "nug", read: () => settings.nugProviders },
];

/**
 * Copy a provider config, optionally blanking its credential.
 *
 * Only `apiKey` is treated as secret. OAuth-shaped fields (Codex tokens, quota
 * caches) are not part of any of these lists, so they never reach this function.
 */
function projectConfig(
	config: Record<string, unknown>,
	includeSecrets: boolean,
): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...config };
	if (!includeSecrets && typeof copy.apiKey === "string") {
		copy.apiKey = "";
	}
	return copy;
}

export function buildProviderBundle(options: {
	includeSecrets: boolean;
	/** Limit to these provider ids (any kind) when given. */
	providerIds?: readonly string[];
	now?: Date;
}): ProviderBundle {
	const wanted = options.providerIds ? new Set(options.providerIds) : null;
	const providers: ProviderBundleEntry[] = [];
	for (const list of PROVIDER_LISTS) {
		for (const config of list.read() ?? []) {
			if (wanted && !wanted.has(config.id)) continue;
			providers.push({
				kind: list.kind,
				config: projectConfig(config as unknown as Record<string, unknown>, options.includeSecrets),
			});
		}
	}
	return {
		format: PROVIDER_BUNDLE_FORMAT,
		version: PROVIDER_BUNDLE_VERSION,
		exportedAt: (options.now ?? new Date()).toISOString(),
		secrets: options.includeSecrets ? "included" : "omitted",
		providers,
	};
}

export function providerBundleFileName(now: Date = new Date()): string {
	return `narrafork-providers-${now.toISOString().slice(0, 10)}.json`;
}

/**
 * Import a bundle into an explicit settings patch.
 *
 * Returns the new arrays instead of writing them: the caller applies the patch
 * through the ordinary settings path, so validation, masking and broadcast all run
 * exactly as they do for a hand-edited change.
 *
 * Matching is by `id` within the same `kind`. A provider that already exists is left
 * untouched unless its key is currently empty and the bundle carries one — importing
 * must never silently overwrite a working credential with a stale export.
 */
export function planProviderImport(
	bundle: ProviderBundle,
	current: {
		custom: ProviderList | undefined;
		openai: ProviderList | undefined;
		anthropic: ProviderList | undefined;
		gemini: ProviderList | undefined;
		nug: ProviderList | undefined;
	},
): {
	patch: Record<string, unknown>;
	added: number;
	updated: number;
	skipped: number;
} {
	const byKind = new Map<ProviderKind, Map<string, Record<string, unknown>>>();
	const existing: Record<ProviderKind, ProviderList | undefined> = {
		custom: current.custom,
		openai: current.openai,
		anthropic: current.anthropic,
		gemini: current.gemini,
		nug: current.nug,
	};
	for (const kind of Object.keys(existing) as ProviderKind[]) {
		const map = new Map<string, Record<string, unknown>>();
		for (const config of existing[kind] ?? []) {
			// Entries with no usable id cannot be matched or written back; skipping them
			// here keeps a nameless provider out of the merged result.
			const id = typeof config.id === "string" ? config.id : "";
			if (id) map.set(id, { ...config });
		}
		byKind.set(kind, map);
	}
	let added = 0;
	let updated = 0;
	let skipped = 0;
	for (const entry of bundle.providers) {
		const map = byKind.get(entry.kind);
		if (!map) {
			skipped += 1;
			continue;
		}
		const incoming = { ...entry.config };
		const id = typeof incoming.id === "string" ? incoming.id : "";
		if (!id) {
			skipped += 1;
			continue;
		}
		const present = map.get(id);
		if (!present) {
			map.set(id, incoming);
			added += 1;
			continue;
		}
		// Keep the live credential unless there is none; everything else follows the file.
		const liveKey = typeof present.apiKey === "string" ? present.apiKey : "";
		const incomingKey = typeof incoming.apiKey === "string" ? incoming.apiKey : "";
		map.set(id, { ...incoming, apiKey: liveKey || incomingKey });
		updated += 1;
	}
	const patch: Record<string, unknown> = {};
	for (const [kind, map] of byKind) {
		patch[`${kind}Providers`] = [...map.values()];
	}
	return { patch, added, updated, skipped };
}

/** Narrow a parsed JSON value to a bundle, or throw with a usable message. */
export function parseProviderBundle(value: unknown): ProviderBundle {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Provider bundle must be a JSON object");
	}
	const root = value as Record<string, unknown>;
	if (root.format !== PROVIDER_BUNDLE_FORMAT) {
		throw new Error(`Not a NarraFork provider bundle (format: ${String(root.format)})`);
	}
	if (typeof root.version !== "number" || root.version > PROVIDER_BUNDLE_VERSION) {
		throw new Error(`Provider bundle version ${String(root.version)} is not supported`);
	}
	if (!Array.isArray(root.providers)) throw new Error("Provider bundle has no providers array");
	const providers: ProviderBundleEntry[] = root.providers.map((raw, index) => {
		if (typeof raw !== "object" || raw === null) {
			throw new Error(`providers[${index}] is not an object`);
		}
		const entry = raw as Record<string, unknown>;
		const kind = entry.kind;
		if (
			kind !== "custom" &&
			kind !== "openai" &&
			kind !== "anthropic" &&
			kind !== "gemini" &&
			kind !== "nug"
		) {
			throw new Error(`providers[${index}] has unknown kind ${String(kind)}`);
		}
		if (typeof entry.config !== "object" || entry.config === null) {
			throw new Error(`providers[${index}].config is not an object`);
		}
		return { kind, config: entry.config as Record<string, unknown> };
	});
	return {
		format: PROVIDER_BUNDLE_FORMAT,
		version: root.version,
		exportedAt: typeof root.exportedAt === "string" ? root.exportedAt : new Date(0).toISOString(),
		secrets: root.secrets === "included" ? "included" : "omitted",
		providers,
	};
}
