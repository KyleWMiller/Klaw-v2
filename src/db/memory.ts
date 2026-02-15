import oracledb from "oracledb";
import { getConnection } from "./connection.ts";
import { embed, toOracleVector } from "../embeddings.ts";
import { config } from "../config.ts";

export type MemoryType = "episodic" | "semantic" | "procedural" | "entity";

export interface MemoryRecord {
  id: string;
  type: MemoryType;
  content: string;
  confidence: number;
  accessCount: number;
  metadata: any;
  createdAt: string;
  updatedAt: string;
}

export interface MemorySummary {
  id: string;
  type: MemoryType;
  preview: string;
  score: number;
}

/**
 * Store a memory with deduplication gate.
 * If an existing memory of the same type has cosine similarity > threshold,
 * update it instead of creating a duplicate.
 */
export async function storeMemory(
  type: MemoryType,
  content: string,
  metadata: any = {}
): Promise<{ id: string; deduplicated: boolean }> {
  const vec = await embed(content);
  const vecStr = toOracleVector(vec);
  const conn = await getConnection();

  try {
    // Check for near-duplicate
    const dupResult = await conn.execute<Record<string, any>>(
      `SELECT id, VECTOR_DISTANCE(embedding, TO_VECTOR(:vec), COSINE) AS distance
       FROM memory
       WHERE type = :type
         AND superseded_by IS NULL
         AND embedding IS NOT NULL
       ORDER BY distance ASC
       FETCH FIRST 1 ROWS ONLY`,
      { vec: vecStr, type },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const dup = dupResult.rows?.[0];
    const similarity = dup ? 1 - (dup.DISTANCE ?? 1) : 0;

    if (dup && similarity > config.MEMORY_DEDUP_THRESHOLD) {
      // Update existing memory instead of creating duplicate
      const idHex = Buffer.from(dup.ID).toString("hex").toUpperCase();
      await conn.execute(
        `UPDATE memory
         SET updated_at = SYSTIMESTAMP,
             access_count = access_count + 1,
             content = :content,
             embedding = TO_VECTOR(:vec),
             metadata = :metadata
         WHERE id = :id`,
        {
          content,
          vec: vecStr,
          metadata: JSON.stringify(metadata),
          id: dup.ID,
        },
        { autoCommit: true }
      );
      return { id: idHex, deduplicated: true };
    }

    // Insert new memory
    const insertResult = await conn.execute<any>(
      `INSERT INTO memory (type, content, metadata, embedding)
       VALUES (:type, :content, :metadata, TO_VECTOR(:vec))
       RETURNING id INTO :id`,
      {
        type,
        content,
        metadata: JSON.stringify(metadata),
        vec: vecStr,
        id: { dir: oracledb.BIND_OUT, type: oracledb.BUFFER },
      },
      { autoCommit: true }
    );

    const newId = Buffer.from(insertResult.outBinds.id[0]).toString("hex").toUpperCase();
    return { id: newId, deduplicated: false };
  } finally {
    await conn.close();
  }
}

/**
 * Hybrid search: vector similarity + Oracle Text keyword, merged with RRF.
 */
export async function recallMemory(
  query: string,
  opts: { type?: MemoryType; limit?: number; ids?: string[] } = {}
): Promise<MemoryRecord[]> {
  const limit = opts.limit ?? 10;
  const conn = await getConnection();

  try {
    // If specific IDs requested, hydrate them directly
    if (opts.ids?.length) {
      const placeholders = opts.ids.map((_, i) => `:id${i}`).join(",");
      const binds: Record<string, any> = {};
      opts.ids.forEach((id, i) => {
        binds[`id${i}`] = Buffer.from(id, "hex");
      });

      const result = await conn.execute<Record<string, any>>(
        `SELECT id, type, content, confidence, access_count,
                metadata, TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
                TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
         FROM memory
         WHERE id IN (${placeholders})
           AND superseded_by IS NULL`,
        binds,
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );

      // Bump access count
      for (const id of opts.ids) {
        await conn.execute(
          `UPDATE memory SET access_count = access_count + 1, last_accessed = SYSTIMESTAMP
           WHERE id = :id`,
          { id: Buffer.from(id, "hex") }
        );
      }
      await conn.execute("COMMIT");

      return (result.rows ?? []).map(rowToRecord);
    }

    // Vector search
    const vec = await embed(query);
    const vecStr = toOracleVector(vec);
    const typeFilter = opts.type ? "AND type = :type" : "";
    const typeBinds = opts.type ? { type: opts.type } : {};

    const vectorResult = await conn.execute<Record<string, any>>(
      `SELECT id, type, content, confidence, access_count, metadata,
              TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
              TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
              VECTOR_DISTANCE(embedding, TO_VECTOR(:vec), COSINE) AS distance
       FROM memory
       WHERE superseded_by IS NULL
         AND embedding IS NOT NULL
         ${typeFilter}
       ORDER BY distance ASC
       FETCH FIRST :lim ROWS ONLY`,
      { vec: vecStr, lim: limit * 2, ...typeBinds },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    // Keyword search via Oracle Text
    // Escape special characters for CONTAINS query
    const safeQuery = query.replace(/[{}()[\]&|!~^"'\\%_]/g, " ").trim();
    let keywordResult: { rows?: any[] } = { rows: [] };
    if (safeQuery.length > 0) {
      try {
        keywordResult = await conn.execute<Record<string, any>>(
          `SELECT id, type, content, confidence, access_count, metadata,
                  TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
                  TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
                  SCORE(1) AS text_score
           FROM memory
           WHERE CONTAINS(content, :query, 1) > 0
             AND superseded_by IS NULL
             ${typeFilter}
           ORDER BY text_score DESC
           FETCH FIRST :lim ROWS ONLY`,
          { query: safeQuery, lim: limit * 2, ...typeBinds },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
      } catch {
        // Oracle Text search can fail on certain queries — fall back to vector only
      }
    }

    // Reciprocal Rank Fusion
    const scores = new Map<string, { score: number; record: MemoryRecord }>();

    (vectorResult.rows ?? []).forEach((row, rank) => {
      const id = Buffer.from(row.ID).toString("hex").toUpperCase();
      const rrf = 1 / (60 + rank);
      const existing = scores.get(id);
      if (existing) {
        existing.score += rrf;
      } else {
        scores.set(id, { score: rrf, record: rowToRecord(row) });
      }
    });

    (keywordResult.rows ?? []).forEach((row, rank) => {
      const id = Buffer.from(row.ID).toString("hex").toUpperCase();
      const rrf = 1 / (60 + rank);
      const existing = scores.get(id);
      if (existing) {
        existing.score += rrf;
      } else {
        scores.set(id, { score: rrf, record: rowToRecord(row) });
      }
    });

    // Sort by combined RRF score, take top N
    const merged = [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return merged.map((m) => m.record);
  } finally {
    await conn.close();
  }
}

/**
 * Get memory summaries for progressive disclosure.
 * Returns compact summaries (id, type, preview) within a token budget.
 */
export async function getMemorySummaries(
  query: string,
  tokenBudget: number = config.PRELOAD_TOKEN_BUDGET,
  opts: { type?: MemoryType } = {}
): Promise<MemorySummary[]> {
  const memories = await recallMemory(query, { limit: 20, ...opts });
  const summaries: MemorySummary[] = [];
  let tokensUsed = 0;

  for (const mem of memories) {
    // Rough token estimate: 1 token ≈ 4 chars
    const preview = mem.content.slice(0, 200);
    const entryTokens = Math.ceil((mem.id.length + mem.type.length + preview.length) / 4);

    if (tokensUsed + entryTokens > tokenBudget) break;

    summaries.push({
      id: mem.id,
      type: mem.type,
      preview: preview + (mem.content.length > 200 ? "..." : ""),
      score: 0, // RRF scores are relative, not absolute
    });

    tokensUsed += entryTokens;
  }

  return summaries;
}

/**
 * Supersede a memory (soft delete).
 */
export async function forgetMemory(
  id: string,
  replacedById?: string
): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.execute(
      `UPDATE memory
       SET superseded_by = :replaced_by
       WHERE id = :id`,
      {
        id: Buffer.from(id, "hex"),
        replaced_by: replacedById ? Buffer.from(replacedById, "hex") : null,
      },
      { autoCommit: true }
    );
  } finally {
    await conn.close();
  }
}

/**
 * List goals (semantic memories with deadline metadata).
 */
export async function listGoals(): Promise<MemoryRecord[]> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<Record<string, any>>(
      `SELECT id, type, content, confidence, access_count, metadata,
              TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
              TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
       FROM memory
       WHERE type = 'semantic'
         AND superseded_by IS NULL
         AND JSON_EXISTS(metadata, '$.deadline')
       ORDER BY JSON_VALUE(metadata, '$.deadline') ASC NULLS LAST`,
      {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    return (result.rows ?? []).map(rowToRecord);
  } finally {
    await conn.close();
  }
}

/**
 * Complete a goal by superseding it.
 */
export async function completeGoal(id: string): Promise<void> {
  await forgetMemory(id);
}

function rowToRecord(row: any): MemoryRecord {
  let metadata = {};
  if (row.METADATA) {
    try {
      metadata = typeof row.METADATA === "string" ? JSON.parse(row.METADATA) : row.METADATA;
    } catch {}
  }

  return {
    id: Buffer.from(row.ID).toString("hex").toUpperCase(),
    type: row.TYPE as MemoryType,
    content: row.CONTENT,
    confidence: row.CONFIDENCE ?? 1,
    accessCount: row.ACCESS_COUNT ?? 0,
    metadata,
    createdAt: row.CREATED_AT,
    updatedAt: row.UPDATED_AT,
  };
}
