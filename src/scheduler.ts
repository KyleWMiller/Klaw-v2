import { CronExpressionParser } from "cron-parser";
import {
  getTasksDue,
  updateTaskLastRun,
  updateTaskStatus,
  logTaskRun,
  type TaskRecord,
} from "./db/tasks.ts";
import { send } from "./agent.ts";
import { logTokenUsage } from "./db/tokens.ts";

const EVAL_INTERVAL_MS = 60_000;

let intervalHandle: ReturnType<typeof setInterval> | undefined;
let running = false;

export function computeNextRun(
  type: string,
  schedule: string | null
): Date | null {
  if (!schedule) return null;

  switch (type) {
    case "cron": {
      const expr = CronExpressionParser.parse(schedule);
      return expr.next().toDate();
    }
    case "interval": {
      const seconds = parseInt(schedule, 10);
      if (isNaN(seconds) || seconds <= 0) return null;
      return new Date(Date.now() + seconds * 1000);
    }
    case "once": {
      const date = new Date(schedule);
      return isNaN(date.getTime()) ? null : date;
    }
    default:
      return null;
  }
}

async function executeTask(task: TaskRecord): Promise<void> {
  console.log(`[scheduler] Executing task: ${task.name} (${task.id})`);

  const startTime = Date.now();

  try {
    const response = await send(task.prompt, {
      model: "claude-sonnet-4-5-20250929",
      mcpConfig: "klaw-mcp.json",
      resume: false,
      updateSession: false,
      allowedTools: [
        "mcp__klaw__send_message",
        "mcp__klaw__store_memory",
        "mcp__klaw__recall_memory",
        "mcp__klaw__forget_memory",
        "mcp__klaw__list_goals",
        "mcp__klaw__complete_goal",
        "mcp__klaw__schedule_task",
        "mcp__klaw__list_tasks",
        "mcp__klaw__pause_task",
        "mcp__klaw__resume_task",
        "mcp__klaw__cancel_task",
      ],
    });

    const tokensUsed =
      response.usage.input_tokens + response.usage.output_tokens;

    await logTaskRun(task.id, "success", response.result, tokensUsed);

    logTokenUsage({
      model: "sonnet",
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      sessionId: response.session_id,
      source: "task",
    }).catch((err) =>
      console.error("[scheduler] Token log failed:", err.message)
    );

    const now = new Date();
    if (task.type === "once") {
      await updateTaskLastRun(task.id, now, null);
      await updateTaskStatus(task.id, "completed");
    } else {
      const nextRun = computeNextRun(task.type, task.schedule);
      await updateTaskLastRun(task.id, now, nextRun);
    }

    console.log(
      `[scheduler] Task ${task.name} completed in ${Date.now() - startTime}ms`
    );
  } catch (err: any) {
    console.error(`[scheduler] Task ${task.name} failed:`, err.message);

    await logTaskRun(task.id, "error", err.message, null).catch(() => {});

    // Still advance next_run so repeating tasks don't get stuck
    const now = new Date();
    if (task.type === "once") {
      await updateTaskLastRun(task.id, now, null);
      await updateTaskStatus(task.id, "completed");
    } else {
      const nextRun = computeNextRun(task.type, task.schedule);
      await updateTaskLastRun(task.id, now, nextRun);
    }
  }
}

async function evaluate(): Promise<void> {
  if (running) return;

  running = true;
  try {
    const tasks = await getTasksDue();
    if (tasks.length === 0) return;

    console.log(`[scheduler] ${tasks.length} task(s) due`);

    for (const task of tasks) {
      await executeTask(task);
    }
  } catch (err: any) {
    console.error("[scheduler] Evaluation error:", err.message);
  } finally {
    running = false;
  }
}

export function startScheduler(): void {
  console.log("[scheduler] Starting (60s interval)");
  evaluate();
  intervalHandle = setInterval(evaluate, EVAL_INTERVAL_MS);
}

export function stopScheduler(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = undefined;
    console.log("[scheduler] Stopped");
  }
}
