import { z } from "zod/v4";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_ALLOWED_USER_ID: z.coerce.number().int(),

  ORACLE_USER: z.string().default("klaw"),
  ORACLE_PASSWORD: z.string(),
  ORACLE_CONNECTION_STRING: z.string().default("localhost:1521/FREEPDB1"),

  BUDGET_WINDOW_HOURS: z.coerce.number().default(5),
  BUDGET_TOKEN_LIMIT: z.coerce.number().default(2_000_000),

  // Embeddings
  OPENAI_API_KEY: z.string().optional(),
  EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
  EMBEDDING_DIMENSIONS: z.coerce.number().default(1536),

  // Memory
  PRELOAD_TOKEN_BUDGET: z.coerce.number().default(2000),
  RECALL_TOKEN_BUDGET: z.coerce.number().default(4000),
  MEMORY_DEDUP_THRESHOLD: z.coerce.number().default(0.92),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
