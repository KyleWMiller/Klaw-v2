import { Bot, Context, InputFile } from "grammy";
import { hydrateFiles, type FileFlavor } from "@grammyjs/files";
import { config } from "./config.ts";
import { send, clearSession, type ClaudeResponse } from "./agent.ts";
import { selectModel } from "./router.ts";
import { logTokenUsage } from "./db/tokens.ts";
import { storeMessage } from "./db/conversations.ts";
import { buildMemoryContext, parseIntentTags, processIntentTags } from "./memory.ts";
import { prepareTempPath, inferExtension, buildMediaPrompt, cleanupTempFile } from "./media.ts";
import { transcribe, synthesize } from "./voice.ts";
import { upsertTaskByName, cancelTaskByName } from "./db/tasks.ts";
import { computeNextRun } from "./scheduler.ts";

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

// Extra tools loaded from env (e.g. file/shell tools for project work)
const EXTRA_TOOLS = config.EXTRA_ALLOWED_TOOLS
  ? config.EXTRA_ALLOWED_TOOLS.split(",").map((t) => t.trim()).filter(Boolean)
  : [];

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

// --- Proactive commands ---

const BRIEFING_PROMPT = `You are Klaw, a personal AI assistant. It's time for the daily morning briefing.
Use recall_memory to check for active goals, recent events, and anything the user should know about today.
Then use send_message to send a concise morning briefing to the user.
Keep it brief — 3-5 bullet points max. Include any upcoming deadlines from goals.
If there's nothing notable, send a short "all clear" message.`;

const CHECKIN_PROMPT = `You are Klaw, a personal AI assistant. This is a periodic check-in evaluation.
Use recall_memory to review recent context — goals, deadlines, recent conversations.
Decide whether the user would benefit from a message right now. Reasons to reach out:
- An upcoming deadline (within 24 hours)
- A follow-up on something discussed recently
- A goal that hasn't been updated in a while
If you decide to reach out, use send_message with something helpful and contextual.
If there's nothing worth interrupting the user about, do NOT send a message — just respond with "No check-in needed."`;

bot.command("briefing", async (ctx) => {
  const arg = ctx.match?.trim();

  if (arg === "off") {
    const count = await cancelTaskByName("morning-briefing");
    await ctx.reply(count > 0 ? "Morning briefing cancelled." : "No active briefing task found.");
    return;
  }

  // Parse optional time (HH:MM), default 09:00
  let hour = 9;
  let minute = 0;
  if (arg) {
    const match = arg.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      await ctx.reply("Usage: /briefing [HH:MM|off]");
      return;
    }
    hour = parseInt(match[1]!, 10);
    minute = parseInt(match[2]!, 10);
    if (hour > 23 || minute > 59) {
      await ctx.reply("Invalid time. Use HH:MM (24-hour format).");
      return;
    }
  }

  const cronExpr = `${minute} ${hour} * * *`;
  const nextRun = computeNextRun("cron", cronExpr);

  const { id, created } = await upsertTaskByName(
    "morning-briefing",
    "cron",
    cronExpr,
    BRIEFING_PROMPT,
    nextRun
  );

  const timeStr = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  await ctx.reply(
    `${created ? "Morning briefing scheduled" : "Morning briefing updated"}: daily at ${timeStr}.`
  );
});

bot.command("checkin", async (ctx) => {
  const arg = ctx.match?.trim();

  if (arg === "off") {
    const count = await cancelTaskByName("smart-checkin");
    await ctx.reply(count > 0 ? "Smart check-in cancelled." : "No active check-in task found.");
    return;
  }

  // Parse optional interval (Nh), default 4h
  let hours = 4;
  if (arg) {
    const match = arg.match(/^(\d+)h$/i);
    if (!match) {
      await ctx.reply("Usage: /checkin [Nh|off] (e.g. /checkin 6h)");
      return;
    }
    hours = parseInt(match[1]!, 10);
    if (hours < 1 || hours > 24) {
      await ctx.reply("Interval must be between 1h and 24h.");
      return;
    }
  }

  const intervalSeconds = String(hours * 3600);
  const nextRun = computeNextRun("interval", intervalSeconds);

  const { id, created } = await upsertTaskByName(
    "smart-checkin",
    "interval",
    intervalSeconds,
    CHECKIN_PROMPT,
    nextRun
  );

  await ctx.reply(
    `${created ? "Smart check-in scheduled" : "Smart check-in updated"}: every ${hours} hour${hours > 1 ? "s" : ""}.`
  );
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
      allowedTools: [...MCP_TOOLS, ...EXTRA_TOOLS],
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
      allowedTools: ["Read", ...MCP_TOOLS, ...EXTRA_TOOLS],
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
      allowedTools: ["Read", ...MCP_TOOLS, ...EXTRA_TOOLS],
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

// --- Voice messages ---

bot.on("message:voice", async (ctx) => {
  const chatId = ctx.chat.id;
  const voice = ctx.message.voice;

  let tempPath: string | undefined;
  let ttsOggPath: string | undefined;
  try {
    await bot.api.sendChatAction(chatId, "typing");

    // Download voice OGG
    const file = await ctx.getFile();
    const ext = inferExtension(file.file_path, "audio/ogg");
    tempPath = prepareTempPath(ext);
    await file.download(tempPath);
    console.log(`[voice] Downloaded: ${tempPath} (${voice.duration}s)`);

    // Transcribe
    const transcription = await transcribe(tempPath);
    console.log(`[voice] Transcription: ${transcription}`);

    // Route through standard pipeline
    const { model, tier, budgetPct } = await selectModel(transcription);
    console.log(`Routing: tier=${tier} model=${model} budget=${budgetPct.toFixed(1)}%`);

    const memoryContext = await buildMemoryContext(transcription);
    if (memoryContext) {
      console.log("[memory] Context injected into system prompt:\n" + memoryContext);
    }

    const response = await send(transcription, {
      model,
      mcpConfig: "klaw-mcp.json",
      systemPrompt: memoryContext || undefined,
      allowedTools: [...MCP_TOOLS, ...EXTRA_TOOLS],
    });

    // Post-process (same as handleResponse but send as voice)
    const parsed = parseIntentTags(response.result);

    logTokenUsage({
      model: tier,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      sessionId: response.session_id,
      source: "chat",
    }).catch((err) => console.error("Token logging failed:", err.message));

    storeMessage({
      role: "user",
      content: `[Voice] ${transcription}`,
      sessionId: response.session_id,
      model: tier,
      metadata: {
        contentType: "voice",
        fileId: voice.file_id,
        fileUniqueId: voice.file_unique_id,
        duration: voice.duration,
        transcription,
      },
    }).catch((err) => console.error("Message store failed:", err.message));

    storeMessage({
      role: "assistant",
      content: parsed.cleanText,
      sessionId: response.session_id,
      model: tier,
    }).catch((err) => console.error("Message store failed:", err.message));

    if (parsed.remembers.length || parsed.goals.length || parsed.completions.length) {
      console.log("[intent] Tags found:", {
        remembers: parsed.remembers,
        goals: parsed.goals,
        completions: parsed.completions,
      });
      processIntentTags(parsed).catch((err) => console.error("Intent processing failed:", err.message));
    }

    // Respond with voice (modality matching)
    try {
      ttsOggPath = await synthesize(parsed.cleanText);
      await bot.api.sendVoice(chatId, new InputFile(ttsOggPath));
    } catch (ttsErr: any) {
      console.error("[voice] TTS failed, falling back to text:", ttsErr.message);
      await sendChunked(chatId, parsed.cleanText);
    }
  } catch (err: any) {
    console.error("Agent error:", err);
    await ctx.reply(`Error: ${err.message}`);
  } finally {
    if (tempPath) cleanupTempFile(tempPath);
    if (ttsOggPath) cleanupTempFile(ttsOggPath);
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
