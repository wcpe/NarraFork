/**
 * Codex 套餐层级的默认顺序。
 *
 * 单独放在这个叶子模块里，是因为它同时被设置默认值（`settings/defaults.ts`）和
 * `codex-manager` 使用。放在 `codex-manager` 里会让 `defaults.ts` 反向依赖它：
 * `codex-manager` 在模块求值期间先加载设置模块，那时它自己的常量还没初始化，
 * 打包产物（尤其编译后的单文件）里就会读到 `undefined` 并在展开时报错。
 */
import type { CodexPlanTier } from "./codex-usage-summary";

export const DEFAULT_CODEX_TIER_ORDER: CodexPlanTier[] = [
	"pro",
	"prolite",
	"plus",
	"team",
	"k12",
	"free",
];
