import { testConnection, closePool } from "./db/connection.ts";
import { startBot, stopBot } from "./telegram.ts";

async function main() {
  console.log("Klaw v2 starting...");

  // Test Oracle connection
  console.log("Connecting to Oracle 26ai...");
  await testConnection();
  console.log("Oracle connection OK.");

  // Start Telegram bot
  await startBot();
}

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  await stopBot();
  await closePool();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await stopBot();
  await closePool();
  process.exit(0);
});

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
