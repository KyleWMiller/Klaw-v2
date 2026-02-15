import { testConnection, closePool } from "./db/connection.ts";
import { startBot, stopBot } from "./telegram.ts";
import { startScheduler, stopScheduler } from "./scheduler.ts";
import { writeFileSync, statSync, openSync, readSync, closeSync } from "fs";

const MCP_LOG = "/tmp/klaw-mcp.log";

function startMcpLogTail() {
  // Clear/create the log file
  writeFileSync(MCP_LOG, "");
  let offset = 0;

  const interval = setInterval(() => {
    try {
      const size = statSync(MCP_LOG).size;
      if (size > offset) {
        const fd = openSync(MCP_LOG, "r");
        const buf = Buffer.alloc(size - offset);
        readSync(fd, buf, 0, buf.length, offset);
        closeSync(fd);
        offset = size;
        process.stdout.write(buf);
      }
    } catch {}
  }, 200);

  return () => clearInterval(interval);
}

let stopLogTail: (() => void) | undefined;

async function main() {
  console.log("Klaw v2 starting...");

  // Start tailing MCP log file
  stopLogTail = startMcpLogTail();

  // Test Oracle connection
  console.log("Connecting to Oracle 26ai...");
  await testConnection();
  console.log("Oracle connection OK.");

  // Start Telegram bot
  await startBot();

  // Start task scheduler
  startScheduler();
}

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  stopScheduler();
  stopLogTail?.();
  await stopBot();
  await closePool();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  stopScheduler();
  stopLogTail?.();
  await stopBot();
  await closePool();
  process.exit(0);
});

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
