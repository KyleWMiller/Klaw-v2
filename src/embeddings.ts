import { config } from "./config.ts";

/**
 * Generate an embedding vector for the given text.
 * Currently uses OpenAI text-embedding-3-small (1536 dims).
 * Pluggable: swap to Oracle DBMS_VECTOR or other provider later.
 */
export async function embed(text: string): Promise<number[]> {
  if (!config.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY required for embeddings");
  }

  const res = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: config.EMBEDDING_MODEL,
      input: text,
      dimensions: config.EMBEDDING_DIMENSIONS,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI embeddings API error ${res.status}: ${body}`);
  }

  const json = (await res.json()) as {
    data: { embedding: number[] }[];
  };

  return json.data[0]!.embedding;
}

/**
 * Convert a number[] embedding to the Oracle VECTOR literal format.
 * Oracle expects: '[0.1, 0.2, ...]'
 */
export function toOracleVector(vec: number[]): string {
  return `[${vec.join(",")}]`;
}
