import { Bot } from "grammy";
import { config } from "./config.ts";
import { send, clearSession } from "./agent.ts";
import { selectModel } from "./router.ts";
import { logTokenUsage } from "./db/tokens.ts";
import { storeMessage } from "./db/conversations.ts";
import { buildMemoryContext, parseIntentTags, processIntentTags } from "./memory.ts";

export const bot = new Bot(config.TELEGRAM_BOT_TOKEN);

const MAX_MESSAGE_LENGTH = 4000;

async function sendChunked(chatId: number, text: string): Promise<void> {
  if (text.length <= MAX_MESSAGE_LENGTH) {
    await bot.api.sendMessage(chatId, text);
    return;
  }

  // Split on newlines when possible, otherwise hard-cut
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

bot.on("message:text", async (ctx) => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text;

  try {
    await bot.api.sendChatAction(chatId, "typing");

    const { model, tier, budgetPct } = await selectModel(text);
    console.log(`Routing: tier=${tier} model=${model} budget=${budgetPct.toFixed(1)}%`);

    // Build memory context (progressive disclosure)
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
      allowedTools: [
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
      ],
    });

    // Parse intent tags and strip from response
    const parsed = parseIntentTags(response.result);

    // Fire-and-forget: log tokens, store messages, process intents
    logTokenUsage({
      model: tier,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      sessionId: response.session_id,
      source: "chat",
    }).catch((err) => console.error("Token logging failed:", err.message));

    storeMessage({ role: "user", content: text, sessionId: response.session_id, model: tier })
      .catch((err) => console.error("Message store failed:", err.message));
    storeMessage({ role: "assistant", content: parsed.cleanText, sessionId: response.session_id, model: tier })
      .catch((err) => console.error("Message store failed:", err.message));

    if (parsed.remembers.length || parsed.goals.length || parsed.completions.length) {
      console.log("[intent] Tags found:", {
        remembers: parsed.remembers,
        goals: parsed.goals,
        completions: parsed.completions,
      });
      processIntentTags(parsed).catch((err) => console.error("Intent processing failed:", err.message));
    }

    await sendChunked(chatId, parsed.cleanText);
  } catch (err: any) {
    console.error("Agent error:", err);
    await ctx.reply(`Error: ${err.message}`);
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
