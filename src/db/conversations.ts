import oracledb from "oracledb";
import { getConnection } from "./connection.ts";
import { embed, toOracleVector } from "../embeddings.ts";

export interface Message {
  id?: string;
  role: string;
  content: string;
  sessionId?: string;
  model?: string;
}

/**
 * Store a message with its embedding.
 */
export async function storeMessage(msg: Message): Promise<void> {
  const conn = await getConnection();
  try {
    let embeddingClause = "NULL";
    const binds: Record<string, any> = {
      role: msg.role,
      content: msg.content,
      session_id: msg.sessionId ?? null,
      model: msg.model ?? null,
    };

    // Only embed if we have an API key configured
    try {
      const vec = await embed(msg.content);
      embeddingClause = `:embedding`;
      binds.embedding = toOracleVector(vec);
    } catch {
      // Embedding unavailable — store without it
    }

    await conn.execute(
      `INSERT INTO messages (role, content, session_id, model, embedding)
       VALUES (:role, :content, :session_id, :model, ${
         embeddingClause === "NULL" ? "NULL" : `TO_VECTOR(:embedding)`
       })`,
      binds,
      { autoCommit: true }
    );
  } finally {
    await conn.close();
  }
}

/**
 * Get recent messages (for context building).
 */
export async function getRecentMessages(limit: number = 20): Promise<Message[]> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<Record<string, any>>(
      `SELECT role, content, session_id, model
       FROM messages
       ORDER BY created_at DESC
       FETCH FIRST :limit ROWS ONLY`,
      { limit },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    return (result.rows ?? []).reverse().map((r: any) => ({
      role: r.ROLE,
      content: r.CONTENT,
      sessionId: r.SESSION_ID,
      model: r.MODEL,
    }));
  } finally {
    await conn.close();
  }
}

/**
 * Search messages by vector similarity.
 */
export async function searchMessages(
  query: string,
  limit: number = 5
): Promise<{ content: string; role: string; score: number }[]> {
  const vec = await embed(query);
  const conn = await getConnection();
  try {
    const result = await conn.execute<Record<string, any>>(
      `SELECT role, content,
              VECTOR_DISTANCE(embedding, TO_VECTOR(:vec), COSINE) AS distance
       FROM messages
       WHERE embedding IS NOT NULL
       ORDER BY distance ASC
       FETCH FIRST :limit ROWS ONLY`,
      { vec: toOracleVector(vec), limit },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    return (result.rows ?? []).map((r: any) => ({
      role: r.ROLE,
      content: r.CONTENT,
      score: 1 - (r.DISTANCE ?? 0), // convert distance to similarity
    }));
  } finally {
    await conn.close();
  }
}
