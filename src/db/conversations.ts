import oracledb from "oracledb";
import { getConnection } from "./connection.ts";

export interface Message {
  id?: string;
  role: string;
  content: string;
  sessionId?: string;
  model?: string;
  metadata?: Record<string, any>;
}

/**
 * Store a message.
 */
export async function storeMessage(msg: Message): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.execute(
      `INSERT INTO messages (role, content, session_id, model, metadata)
       VALUES (:role, :content, :session_id, :model, :metadata)`,
      {
        role: msg.role,
        content: msg.content,
        session_id: msg.sessionId ?? null,
        model: msg.model ?? null,
        metadata: msg.metadata ? JSON.stringify(msg.metadata) : null,
      },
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

