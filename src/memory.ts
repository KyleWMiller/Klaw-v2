import { getMemorySummaries, storeMemory, completeGoal, type MemorySummary } from "./db/memory.ts";
import { config } from "./config.ts";

/**
 * Build memory context for the system prompt.
 * Progressive disclosure: inject summaries, agent hydrates via MCP.
 */
export async function buildMemoryContext(userMessage: string): Promise<string> {
  let summaries: MemorySummary[];
  try {
    summaries = await getMemorySummaries(userMessage, config.PRELOAD_TOKEN_BUDGET);
  } catch (err: any) {
    console.error("Memory retrieval failed:", err.message);
    return "";
  }

  if (summaries.length === 0) return "";

  const lines = summaries.map(
    (s) => `- [${s.type}] ${s.id}: ${s.preview}`
  );

  return [
    "## Relevant Memories",
    "The following memories may be relevant. Use the recall_memory MCP tool with specific IDs to retrieve full content if needed.",
    "",
    ...lines,
  ].join("\n");
}

// --- Intent tag parsing ---

interface ParsedIntents {
  cleanText: string;
  remembers: string[];
  goals: { content: string; deadline?: string }[];
  completions: string[];
}

const REMEMBER_RE = /\[REMEMBER:\s*(.+?)\]/gi;
const GOAL_RE = /\[GOAL:\s*(.+?)(?:\s*\|\s*deadline:\s*(.+?))?\]/gi;
const DONE_RE = /\[DONE:\s*(.+?)\]/gi;

/**
 * Parse intent tags from Claude's response and strip them.
 */
export function parseIntentTags(text: string): ParsedIntents {
  const remembers: string[] = [];
  const goals: { content: string; deadline?: string }[] = [];
  const completions: string[] = [];

  for (const match of text.matchAll(REMEMBER_RE)) {
    remembers.push(match[1]!.trim());
  }

  for (const match of text.matchAll(GOAL_RE)) {
    goals.push({
      content: match[1]!.trim(),
      deadline: match[2]?.trim(),
    });
  }

  for (const match of text.matchAll(DONE_RE)) {
    completions.push(match[1]!.trim());
  }

  // Strip all intent tags from the text
  const cleanText = text
    .replace(REMEMBER_RE, "")
    .replace(GOAL_RE, "")
    .replace(DONE_RE, "")
    .replace(/\n{3,}/g, "\n\n") // collapse extra newlines left behind
    .trim();

  return { cleanText, remembers, goals, completions };
}

/**
 * Process intent tags: store memories and complete goals.
 * Runs async — errors are logged, not thrown.
 */
export async function processIntentTags(parsed: ParsedIntents): Promise<void> {
  for (const content of parsed.remembers) {
    try {
      await storeMemory("semantic", content);
    } catch (err: any) {
      console.error("Failed to store [REMEMBER]:", err.message);
    }
  }

  for (const goal of parsed.goals) {
    try {
      const metadata: any = { category: "goal" };
      if (goal.deadline) metadata.deadline = goal.deadline;
      await storeMemory("semantic", goal.content, metadata);
    } catch (err: any) {
      console.error("Failed to store [GOAL]:", err.message);
    }
  }

  for (const goalRef of parsed.completions) {
    try {
      // goalRef could be an ID or text description
      // If it looks like a hex ID (32 chars), use it directly
      if (/^[0-9A-Fa-f]{32}$/.test(goalRef)) {
        await completeGoal(goalRef);
      } else {
        console.log(`[DONE] tag with text reference (not ID): "${goalRef}" — skipping auto-complete`);
      }
    } catch (err: any) {
      console.error("Failed to complete [DONE]:", err.message);
    }
  }
}
