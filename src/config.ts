import { z } from "zod/v4";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_ALLOWED_USER_ID: z.coerce.number().int(),

  ORACLE_USER: z.string().default("klaw"),
  ORACLE_PASSWORD: z.string(),
  ORACLE_CONNECTION_STRING: z.string().default("localhost:1521/FREEPDB1"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const config = parsed.data;
