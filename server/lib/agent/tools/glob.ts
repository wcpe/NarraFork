import { z } from "zod/v4";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../fs-secret-paths";
import { settings } from "../../settings";
import { toolSpecPathError } from "../../spec-uri";
import { withDeviceParam } from "../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { detectRootSearch } from "../execution/root-search-guard";
import { getToolBackend } from "../execution/tool-backend";
import type { ToolDefinition, ToolResult } from "../types";

const MAX_RESULTS = 500;

export const globTool: ToolDefinition = {
	name: "Glob",
	executionRouting: {
		kind: "single",
		resolve(input) {
			return {
				key: "primary",
				operation: "search",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(typeof input.path === "string" ? { path: input.path } : {}),
			};
		},
	},
	description:
		"- Fast file pattern matching tool that works with any codebase size\n" +
		'- Supports glob patterns like "**/*.js" or "src/**/*.ts"\n' +
		"- Returns matching file paths sorted by modification time\n" +
		"- Use this tool when you need to find local filesystem files by name patterns\n" +
		'- This tool does not enumerate spec:// Dynamic Spec virtual files; use Grep with path "spec://" or Read known spec:// files instead\n' +
		"- When you are doing an open ended search that may require multiple rounds of globbing and grepping, use the Agent tool instead\n" +
		"- You can call multiple tools in a single response. It is always better to speculatively perform multiple searches in parallel if they are potentially useful.",
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			pattern: {
				description: "The glob pattern to match files against",
				type: "string",
			},
			path: {
				description:
					'The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.',
				type: "string",
			},
			dot: {
				description:
					"Whether to match dotfiles and dot-directories (paths starting with '.'). Defaults to false. Set to true to include hidden files/directories such as .env or .config.",
				type: "boolean",
			},
		},
		required: ["pattern"],
		additionalProperties: false,
	}),
	parameters: z.object({
		pattern: z.string().describe("Glob pattern to match files, e.g. '**/*.ts' or 'src/*.json'"),
		path: z.string().optional().describe("Base directory to search from. Defaults to cwd"),
		dot: z
			.boolean()
			.optional()
			.describe("Match hidden files/directories (paths starting with '.'). Defaults to false"),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const specError = toolSpecPathError("Glob", args);
		if (specError) return { output: specError, isError: true };
		const {
			pattern,
			path: pathArg,
			dot,
			device,
		} = args as { pattern: string; path?: string; dot?: boolean; device?: string };
		try {
			const backend = getToolBackend(ctx, device);
			const base = toolBaseCwd(backend, ctx.cwd);
			// Resolve relative paths against the backend's base cwd (device default
			// cwd for remote, narrator cwd for local).
			const cwd = pathArg ? resolveBackendPath(backend, base, pathArg) : base;
			// Application authorization guard enforced in every permission mode: do not
			// enumerate inside a NarraFork platform secret store on the host.
			if (backend.kind === "local" && isSecretPlatformPath(cwd)) {
				return { output: SECRET_PATH_TOOL_REFUSAL, isError: true };
			}
			// 与 Grep 同一道闸：从盘符根/家目录起匹配会遍历整棵树。远端设备自行处理。
			if (backend.kind !== "remote" && settings.agent.rootSearchGuardEnabled) {
				const violation = detectRootSearch(cwd, settings.agent.rootSearchAllowedPrefixes);
				if (violation) {
					return {
						output:
							`拒绝在 ${violation.path} 匹配：${violation.reason}。` +
							"请把 path 指向具体子目录；若确实需要在这个位置匹配，" +
							"请在设置里把它加入 agent.rootSearchAllowedPrefixes。",
						isError: true,
					};
				}
			}
			const results = await backend.glob(pattern, {
				cwd,
				dot: dot ?? false,
				maxResults: MAX_RESULTS,
			});
			if (results.length === 0) return { output: "No matches found" };
			const truncated = results.length >= MAX_RESULTS ? `\n(limited to ${MAX_RESULTS})` : "";
			return { output: results.join("\n") + truncated };
		} catch (err) {
			return {
				output: `Error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
