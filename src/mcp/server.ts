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

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error("MCP server error:", e);
  process.exit(1);
});
