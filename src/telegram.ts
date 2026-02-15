import { Bot, Context } from "grammy";
import { hydrateFiles, type FileFlavor } from "@grammyjs/files";
import { config } from "./config.ts";
import { send, clearSession, type ClaudeResponse } from "./agent.ts";
import { selectModel } from "./router.ts";
import { logTokenUsage } from "./db/tokens.ts";
import { storeMessage } from "./db/conversations.ts";
import { buildMemoryContext, parseIntentTags, processIntentTags } from "./memory.ts";
import { prepareTempPath, inferExtension, buildMediaPrompt, cleanupTempFile } from "./media.ts";

type MyContext = FileFlavor<Context>;

export const bot = new Bot<MyContext>(config.TELEGRAM_BOT_TOKEN);

// Enable file downloads
bot.api.config.use(hydrateFiles(bot.token));

const MAX_MESSAGE_LENGTH = 4000;

const MCP_TOOLS = [
  "mcp__klaw__store_memory",
  "mcp__klaw__recall_memory",
  "mcp__klaw__forget_memory",
  "mcp__klaw__list_goals",
  "mcp__klaw__complete_goal",
  "mcp__klaw__send_message",
  "mcp__klaw__schedule_task",
  "mcp__klaw__list_tasks",
  "mcp__klaw__pause_task",
  "mcp__klaw__resume_task",
  "mcp__klaw__cancel_task",
  "mcp__klaw__save_file",
];

async function sendChunked(chatId: number, text: string): Promise<void> {
  if (text.length <= MAX_MESSAGE_LENGTH) {
    await bot.api.sendMessage(chatId, text);
    return;
  }

  let remaining = text;
  while (remaining.length > 0) {
    let chunk: string;
    if (remaining.length <= MAX_MESSAGE_LENGTH) {
      chunk = remaining;
      remaining = "";
    } else {
      const cutAt = remaining.lastIndexOf("\n", MAX_MESSAGE_LENGTH);
      const splitAt = cutAt > MAX_MESSAGE_LENGTH * 0.3 ? cutAt : MAX_MESSAGE_LENGTH;
      chunk = remaining.slice(0, splitAt);
      remaining = remaining.slice(splitAt).trimStart();
    }
    await bot.api.sendMessage(chatId, chunk);
  }
}

/**
 * Shared post-processing: intent tags, logging, message storage, send response.
 */
async function handleResponse(
  chatId: number,
  response: ClaudeResponse,
  opts: {
    userContent: string;
    tier: string;
    userMetadata?: Record<string, any>;
  }
): Promise<void> {
  const parsed = parseIntentTags(response.result);

  // Fire-and-forget: log tokens, store messages, process intents
  logTokenUsage({
    model: opts.tier,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    sessionId: response.session_id,
    source: "chat",
  }).catch((err) => console.error("Token logging failed:", err.message));

  storeMessage({
    role: "user",
    content: opts.userContent,
    sessionId: response.session_id,
    model: opts.tier,
    metadata: opts.userMetadata,
  }).catch((err) => console.error("Message store failed:", err.message));

  storeMessage({
    role: "assistant",
    content: parsed.cleanText,
    sessionId: response.session_id,
    model: opts.tier,
  }).catch((err) => console.error("Message store failed:", err.message));

  if (parsed.remembers.length || parsed.goals.length || parsed.completions.length) {
    console.log("[intent] Tags found:", {
      remembers: parsed.remembers,
      goals: parsed.goals,
      completions: parsed.completions,
    });
    processIntentTags(parsed).catch((err) => console.error("Intent processing failed:", err.message));
  }

  await sendChunked(chatId, parsed.cleanText);
}

// Single-user auth middleware
bot.use(async (ctx, next) => {
  if (ctx.from?.id !== config.TELEGRAM_ALLOWED_USER_ID) return;
  await next();
});

bot.command("start", async (ctx) => {
  await ctx.reply("Klaw v2 online.");
});

bot.command("new", async (ctx) => {
  clearSession();
  await ctx.reply("Session cleared.");
});

// --- Text messages ---

bot.on("message:text", async (ctx) => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text;

  try {
    await bot.api.sendChatAction(chatId, "typing");

    const { model, tier, budgetPct } = await selectModel(text);
    console.log(`Routing: tier=${tier} model=${model} budget=${budgetPct.toFixed(1)}%`);

    const memoryContext = await buildMemoryContext(text);
    if (memoryContext) {
      console.log("[memory] Context injected into system prompt:\n" + memoryContext);
    } else {
      console.log("[memory] No relevant memories found");
    }

    const response = await send(text, {
      model,
      mcpConfig: "klaw-mcp.json",
      systemPrompt: memoryContext || undefined,
      allowedTools: MCP_TOOLS,
    });

    await handleResponse(chatId, response, { userContent: text, tier });
  } catch (err: any) {
    console.error("Agent error:", err);
    await ctx.reply(`Error: ${err.message}`);
  }
});

// --- Photo messages ---

bot.on("message:photo", async (ctx) => {
  const chatId = ctx.chat.id;
  const photo = ctx.message.photo.at(-1)!;
  const caption = ctx.message.caption ?? "";

  let tempPath: string | undefined;
  try {
    await bot.api.sendChatAction(chatId, "typing");

    const file = await ctx.getFile();
    const ext = inferExtension(file.file_path, "image/jpeg");
    tempPath = prepareTempPath(ext);
    await file.download(tempPath);
    console.log(`[media] Photo downloaded: ${tempPath} (${photo.width}x${photo.height})`);

    const prompt = buildMediaPrompt(tempPath, {
      caption,
      mediaType: "image/jpeg",
    });

    const searchText = caption || "image photo";
    const { model, tier, budgetPct } = await selectModel(searchText);
    console.log(`Routing: tier=${tier} model=${model} budget=${budgetPct.toFixed(1)}%`);

    const memoryContext = await buildMemoryContext(searchText);
    if (memoryContext) {
      console.log("[memory] Context injected into system prompt:\n" + memoryContext);
    }

    const response = await send(prompt, {
      model,
      mcpConfig: "klaw-mcp.json",
      systemPrompt: memoryContext || undefined,
      allowedTools: ["Read", ...MCP_TOOLS],
    });

    await handleResponse(chatId, response, {
      userContent: caption ? `[Photo] ${caption}` : "[Photo]",
      tier,
      userMetadata: {
        contentType: "photo",
        fileId: photo.file_id,
        fileUniqueId: photo.file_unique_id,
        width: photo.width,
        height: photo.height,
      },
    });
  } catch (err: any) {
    console.error("Agent error:", err);
    await ctx.reply(`Error: ${err.message}`);
  } finally {
    if (tempPath) cleanupTempFile(tempPath);
  }
});

// --- Document messages ---

bot.on("message:document", async (ctx) => {
  const chatId = ctx.chat.id;
  const doc = ctx.message.document;
  const caption = ctx.message.caption ?? "";

  let tempPath: string | undefined;
  try {
    await bot.api.sendChatAction(chatId, "typing");

    const file = await ctx.getFile();
    const ext = inferExtension(file.file_path, doc.mime_type);
    tempPath = prepareTempPath(ext);
    await file.download(tempPath);
    console.log(`[media] Document downloaded: ${tempPath} (${doc.file_name}, ${doc.mime_type})`);

    const prompt = buildMediaPrompt(tempPath, {
      caption,
      fileName: doc.file_name,
      mediaType: doc.mime_type,
    });

    const searchText = caption || doc.file_name || "document file";
    const { model, tier, budgetPct } = await selectModel(searchText);
    console.log(`Routing: tier=${tier} model=${model} budget=${budgetPct.toFixed(1)}%`);

    const memoryContext = await buildMemoryContext(searchText);
    if (memoryContext) {
      console.log("[memory] Context injected into system prompt:\n" + memoryContext);
    }

    const response = await send(prompt, {
      model,
      mcpConfig: "klaw-mcp.json",
      systemPrompt: memoryContext || undefined,
      allowedTools: ["Read", ...MCP_TOOLS],
    });

    await handleResponse(chatId, response, {
      userContent: caption
        ? `[Document: ${doc.file_name}] ${caption}`
        : `[Document: ${doc.file_name}]`,
      tier,
      userMetadata: {
        contentType: "document",
        fileId: doc.file_id,
        fileUniqueId: doc.file_unique_id,
        fileName: doc.file_name,
        mimeType: doc.mime_type,
        fileSize: doc.file_size,
      },
    });
  } catch (err: any) {
    console.error("Agent error:", err);
    await ctx.reply(`Error: ${err.message}`);
  } finally {
    if (tempPath) cleanupTempFile(tempPath);
  }
});

export async function startBot(): Promise<void> {
  bot.catch((err) => {
    console.error("Bot error:", err.message);
  });

  bot.start({
    onStart: () => console.log("Telegram bot started"),
  });
}

export async function stopBot(): Promise<void> {
  await bot.stop();
}
