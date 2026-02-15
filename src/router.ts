import { getUsageInWindow } from "./db/tokens.ts";
import { config } from "./config.ts";

export type Tier = "haiku" | "sonnet" | "opus";

const MODEL_IDS: Record<Tier, string> = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-4-5-20250929",
  opus: "claude-opus-4-6",
};

/**
 * Rule-based message classifier.
 * Returns the ideal tier before budget constraints are applied.
 */
export function classify(message: string): Tier {
  const len = message.length;
  const lower = message.toLowerCase();

  // Short, simple messages → Haiku
  if (len < 80) return "haiku";

  // Markers of complexity → Opus
  const complexPatterns = [
    /\b(analyze|explain|compare|design|architect|implement|debug|refactor)\b/i,
    /\b(why|how does|what if|trade.?off|pros? and cons?)\b/i,
    /```/,       // code blocks
    /\n.*\n.*\n/, // multi-line (3+ lines)
  ];

  for (const pat of complexPatterns) {
    if (pat.test(message)) return "opus";
  }

  // Medium length without complexity markers → Sonnet
  if (len > 300) return "sonnet";

  return "haiku";
}

/**
 * Apply budget degradation to the classified tier.
 *
 * Budget window: configurable hours (default 5).
 * Token budget: configurable (default 2M tokens).
 *
 * <50% used  → classified model
 * 50-80%     → Opus→Sonnet, else unchanged
 * >80%       → everything Haiku
 */
export async function selectModel(message: string): Promise<{ model: string; tier: Tier; budgetPct: number }> {
  const classified = classify(message);
  const usage = await getUsageInWindow(config.BUDGET_WINDOW_HOURS);
  const totalTokens = usage.totalInputTokens + usage.totalOutputTokens;
  const budgetPct = (totalTokens / config.BUDGET_TOKEN_LIMIT) * 100;

  let tier: Tier = classified;

  if (budgetPct > 80) {
    tier = "haiku";
  } else if (budgetPct > 50) {
    if (tier === "opus") tier = "sonnet";
  }

  return {
    model: MODEL_IDS[tier],
    tier,
    budgetPct,
  };
}
