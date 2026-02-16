import { z } from "zod/v4";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_ALLOWED_USER_ID: z.coerce.number().int(),

  ORACLE_USER: z.string().default("klaw"),
  ORACLE_PASSWORD: z.string(),
  ORACLE_CONNECTION_STRING: z.string().default("localhost:1521/FREEPDB1"),

  BUDGET_WINDOW_HOURS: z.coerce.number().default(5),
  BUDGET_TOKEN_LIMIT: z.coerce.number().default(2_000_000),

  // Memory
  PRELOAD_TOKEN_BUDGET: z.coerce.number().default(2000),

  // Voice
  WHISPER_CLI_PATH: z.string().default("whisper-cli"),
  WHISPER_MODEL_PATH: z.string().default(
    `${process.env.HOME}/.klaw2/models/ggml-small.en.bin`
  ),
  PIPER_CLI_PATH: z.string().default(
    `${process.env.HOME}/.klaw2/piper/piper`
  ),
  PIPER_VOICE_PATH: z.string().default(
    `${process.env.HOME}/.klaw2/models/en_US-lessac-medium.onnx`
  ),
  PIPER_SPEAKER: z.coerce.number().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
