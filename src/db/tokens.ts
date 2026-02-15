import oracledb from "oracledb";
import { getConnection } from "./connection.ts";

export interface TokenRecord {
  model: string;
  inputTokens: number;
  outputTokens: number;
  sessionId?: string;
  source?: string;
}

export async function logTokenUsage(record: TokenRecord): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.execute(
      `INSERT INTO token_usage (model, input_tokens, output_tokens, session_id, source)
       VALUES (:model, :input, :output, :session, :source)`,
      {
        model: record.model,
        input: record.inputTokens,
        output: record.outputTokens,
        session: record.sessionId ?? null,
        source: record.source ?? "chat",
      },
      { autoCommit: true }
    );
  } finally {
    await conn.close();
  }
}

export interface WindowUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostEstimate: number;
}

/**
 * Get total token usage within the last N hours.
 */
export async function getUsageInWindow(hours: number): Promise<WindowUsage> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<[number, number]>(
      `SELECT NVL(SUM(input_tokens), 0), NVL(SUM(output_tokens), 0)
       FROM token_usage
       WHERE created_at > SYSTIMESTAMP - INTERVAL :h HOUR`,
      { h: hours },
      { outFormat: oracledb.OUT_FORMAT_ARRAY }
    );

    const [input, output] = result.rows?.[0] ?? [0, 0];

    // Rough cost estimate: weight output 5x input (Sonnet-class pricing)
    const totalCostEstimate = (input + output * 5) / 1_000_000;

    return {
      totalInputTokens: input,
      totalOutputTokens: output,
      totalCostEstimate,
    };
  } finally {
    await conn.close();
  }
}
