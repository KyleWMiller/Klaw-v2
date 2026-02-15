import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

const server = new McpServer({
  name: "klaw",
  version: "0.1.0",
});

// send_message — allows Claude to proactively send a Telegram message.
// Communication with the main bot process is via a local HTTP callback.
// The callback URL is passed as KLAW_CALLBACK_URL env var.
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

      return {
        content: [{ type: "text" as const, text: "Message sent." }],
      };
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error("MCP server error:", e);
  process.exit(1);
});
