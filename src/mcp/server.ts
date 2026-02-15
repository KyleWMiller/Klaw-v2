import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { appendFileSync } from "fs";
import {
  storeMemory,
  recallMemory,
  forgetMemory,
  listGoals,
  completeGoal,
  type MemoryType,
} from "../db/memory.ts";
import {
  createTask,
  getTask,
  listTasks,
  updateTaskStatus,
  updateTaskLastRun,
  type TaskType,
} from "../db/tasks.ts";
import { computeNextRun } from "../scheduler.ts";

const MCP_LOG = process.env.KLAW_MCP_LOG ?? "/tmp/klaw-mcp.log";

function log(msg: string) {
  appendFileSync(MCP_LOG, `[mcp] ${msg}\n`);
}

const server = new McpServer({
  name: "klaw",
  version: "0.1.0",
});

// --- Messaging ---

server.registerTool(
  "send_message",
  {
    description: "Send a Telegram message to the user",
    inputSchema: {
      text: z.string().describe("Message text to send"),
    },
  },
  async ({ text }) => {
    const callbackUrl = process.env.KLAW_CALLBACK_URL;
    if (!callbackUrl) {
      return {
        content: [{ type: "text" as const, text: "Error: no callback URL configured" }],
        isError: true,
      };
    }

    try {
      const res = await fetch(`${callbackUrl}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });

      if (!res.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to send: ${res.status}` }],
          isError: true,
        };
      }

      return { content: [{ type: "text" as const, text: "Message sent." }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// --- Memory ---

server.registerTool(
  "store_memory",
  {
    description:
      "Store a memory. Types: episodic (events), semantic (facts/preferences/goals), procedural (workflows), entity (people/projects). Deduplication is automatic.",
    inputSchema: {
      type: z
        .enum(["episodic", "semantic", "procedural", "entity"])
        .describe("Memory type"),
      content: z.string().describe("Memory content"),
      metadata: z
        .record(z.string(), z.any())
        .optional()
        .describe("Optional metadata (e.g. deadline, entity_type, steps)"),
    },
  },
  async ({ type, content, metadata }) => {
    try {
      log(`store_memory: type=${type} content="${content.slice(0, 80)}${content.length > 80 ? "..." : ""}"`);;
      const result = await storeMemory(type as MemoryType, content, metadata ?? {});
      const action = result.deduplicated ? "Updated existing" : "Created new";
      return {
        content: [
          {
            type: "text" as const,
            text: `${action} memory: ${result.id}`,
          },
        ],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "recall_memory",
  {
    description:
      "Search memories using hybrid vector + keyword search. Optionally pass specific IDs to hydrate full content.",
    inputSchema: {
      query: z.string().optional().describe("Search query text"),
      ids: z.array(z.string()).optional().describe("Specific memory IDs to retrieve"),
      type: z
        .enum(["episodic", "semantic", "procedural", "entity"])
        .optional()
        .describe("Filter by memory type"),
      limit: z.number().optional().describe("Max results (default 10)"),
    },
  },
  async ({ query, ids, type, limit }) => {
    try {
      log(`recall_memory: query="${query ?? ""}" type=${type ?? "all"} ids=${ids?.join(",") ?? "none"}`);
      const memories = await recallMemory(query ?? "", {
        ids,
        type: type as MemoryType | undefined,
        limit,
      });
      log(`recall_memory: ${memories.length} results`);

      if (memories.length === 0) {
        return { content: [{ type: "text" as const, text: "No memories found." }] };
      }

      const text = memories
        .map(
          (m) =>
            `[${m.type}] ${m.id}\n${m.content}${
              Object.keys(m.metadata).length > 0 ? `\nMetadata: ${JSON.stringify(m.metadata)}` : ""
            }`
        )
        .join("\n---\n");

      return { content: [{ type: "text" as const, text }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "forget_memory",
  {
    description: "Supersede (soft-delete) a memory by its ID.",
    inputSchema: {
      id: z.string().describe("Memory ID to forget"),
      replaced_by: z.string().optional().describe("ID of the replacement memory"),
    },
  },
  async ({ id, replaced_by }) => {
    try {
      log(`forget_memory: id=${id} replaced_by=${replaced_by ?? "none"}`);
      await forgetMemory(id, replaced_by);
      return { content: [{ type: "text" as const, text: `Memory ${id} superseded.` }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// --- Goals ---

server.registerTool(
  "list_goals",
  {
    description: "List active goals (semantic memories with deadlines), ordered by deadline.",
    inputSchema: {},
  },
  async () => {
    try {
      log("list_goals");
      const goals = await listGoals();

      if (goals.length === 0) {
        return { content: [{ type: "text" as const, text: "No active goals." }] };
      }

      const text = goals
        .map((g) => {
          const deadline = (g.metadata as any)?.deadline ?? "no deadline";
          return `${g.id}: ${g.content} (deadline: ${deadline})`;
        })
        .join("\n");

      return { content: [{ type: "text" as const, text }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "complete_goal",
  {
    description: "Mark a goal as completed (supersedes the memory).",
    inputSchema: {
      id: z.string().describe("Goal memory ID to complete"),
    },
  },
  async ({ id }) => {
    try {
      log(`complete_goal: id=${id}`);
      await completeGoal(id);
      return { content: [{ type: "text" as const, text: `Goal ${id} completed.` }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tasks ---

server.registerTool(
  "schedule_task",
  {
    description:
      "Schedule a task for Claude to execute later. Types: cron (cron expression, e.g. '0 9 * * *' for 9am daily), interval (seconds between runs, e.g. '3600' for hourly), once (ISO timestamp, e.g. '2026-02-15T14:00:00').",
    inputSchema: {
      name: z.string().describe("Short name for the task"),
      type: z
        .enum(["cron", "interval", "once"])
        .describe("Schedule type"),
      schedule: z
        .string()
        .describe(
          "Schedule value: cron expression, interval in seconds, or ISO timestamp"
        ),
      prompt: z
        .string()
        .describe("The prompt to send to Claude when the task fires"),
    },
  },
  async ({ name, type, schedule, prompt }) => {
    try {
      log(`schedule_task: name="${name}" type=${type} schedule="${schedule}"`);

      const nextRun = computeNextRun(type, schedule);
      if (!nextRun) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: invalid schedule "${schedule}" for type "${type}"`,
            },
          ],
          isError: true,
        };
      }

      const id = await createTask(
        name,
        type as TaskType,
        schedule,
        prompt,
        nextRun
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Task scheduled: ${id}\nName: ${name}\nType: ${type}\nNext run: ${nextRun.toISOString()}`,
          },
        ],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "list_tasks",
  {
    description:
      "List scheduled tasks. Optionally filter by status (active, paused, cancelled, completed).",
    inputSchema: {
      status: z
        .enum(["active", "paused", "cancelled", "completed"])
        .optional()
        .describe("Filter by task status"),
    },
  },
  async ({ status }) => {
    try {
      log(`list_tasks: status=${status ?? "all"}`);
      const tasks = await listTasks(status as any);

      if (tasks.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No tasks found." }],
        };
      }

      const text = tasks
        .map(
          (t) =>
            `${t.id}: ${t.name} [${t.type}] status=${t.status} next_run=${t.nextRun ?? "none"} last_run=${t.lastRun ?? "never"}`
        )
        .join("\n");

      return { content: [{ type: "text" as const, text }] };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "pause_task",
  {
    description: "Pause an active task. It will stop running until resumed.",
    inputSchema: {
      id: z.string().describe("Task ID to pause"),
    },
  },
  async ({ id }) => {
    try {
      log(`pause_task: id=${id}`);
      await updateTaskStatus(id, "paused");
      return {
        content: [{ type: "text" as const, text: `Task ${id} paused.` }],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "resume_task",
  {
    description:
      "Resume a paused task. Recomputes the next run time from the schedule.",
    inputSchema: {
      id: z.string().describe("Task ID to resume"),
    },
  },
  async ({ id }) => {
    try {
      log(`resume_task: id=${id}`);

      const task = await getTask(id);
      if (!task) {
        return {
          content: [
            { type: "text" as const, text: `Error: task ${id} not found` },
          ],
          isError: true,
        };
      }

      const nextRun = computeNextRun(task.type, task.schedule);
      if (nextRun) {
        await updateTaskLastRun(id, task.lastRun ? new Date(task.lastRun) : new Date(), nextRun);
      }

      await updateTaskStatus(id, "active");
      return {
        content: [
          {
            type: "text" as const,
            text: `Task ${id} resumed. Next run: ${nextRun?.toISOString() ?? "unknown"}`,
          },
        ],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "cancel_task",
  {
    description: "Cancel a task permanently. It will not run again.",
    inputSchema: {
      id: z.string().describe("Task ID to cancel"),
    },
  },
  async ({ id }) => {
    try {
      log(`cancel_task: id=${id}`);
      await updateTaskStatus(id, "cancelled");
      return {
        content: [{ type: "text" as const, text: `Task ${id} cancelled.` }],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// --- Files ---

const TEMP_MEDIA_DIR = "/tmp/klaw-media/";

server.registerTool(
  "save_file",
  {
    description:
      "Save a received file to the local filesystem. Only use when the user explicitly asks to save a file. The source must be a temp file from /tmp/klaw-media/.",
    inputSchema: {
      source_path: z
        .string()
        .describe("Path to the temp file (must start with /tmp/klaw-media/)"),
      destination_path: z
        .string()
        .describe("Where to save the file (e.g. ~/projects/app/logo.png)"),
    },
  },
  async ({ source_path, destination_path }) => {
    try {
      log(`save_file: ${source_path} -> ${destination_path}`);

      // Validate source is from temp media dir
      if (!source_path.startsWith(TEMP_MEDIA_DIR)) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: source must be in ${TEMP_MEDIA_DIR}`,
            },
          ],
          isError: true,
        };
      }

      // Resolve ~ to home directory
      const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
      const resolved = destination_path.startsWith("~/")
        ? destination_path.replace("~", home)
        : destination_path;

      // Create parent directories
      const parentDir = resolved.substring(0, resolved.lastIndexOf("/"));
      if (parentDir) {
        const { mkdirSync } = await import("fs");
        mkdirSync(parentDir, { recursive: true });
      }

      // Copy file
      const sourceFile = Bun.file(source_path);
      if (!(await sourceFile.exists())) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: source file not found: ${source_path}`,
            },
          ],
          isError: true,
        };
      }

      await Bun.write(resolved, sourceFile);

      return {
        content: [
          { type: "text" as const, text: `File saved to ${resolved}` },
        ],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error("MCP server error:", e);
  process.exit(1);
});
