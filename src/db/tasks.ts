import oracledb from "oracledb";
import { getConnection } from "./connection.ts";

export type TaskType = "cron" | "interval" | "once";
export type TaskStatus = "active" | "paused" | "cancelled" | "completed";

export interface TaskRecord {
  id: string;
  name: string;
  type: TaskType;
  schedule: string | null;
  prompt: string;
  status: TaskStatus;
  lastRun: string | null;
  nextRun: string | null;
  createdAt: string;
}

export async function createTask(
  name: string,
  type: TaskType,
  schedule: string | null,
  prompt: string,
  nextRun: Date | null
): Promise<string> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<any>(
      `INSERT INTO tasks (name, type, schedule, prompt, next_run)
       VALUES (:name, :typ, :schedule, :prompt, :next_run)
       RETURNING id INTO :id`,
      {
        name,
        typ: type,
        schedule,
        prompt,
        next_run: nextRun,
        id: { dir: oracledb.BIND_OUT, type: oracledb.BUFFER },
      },
      { autoCommit: true }
    );
    return Buffer.from(result.outBinds.id[0]).toString("hex").toUpperCase();
  } finally {
    await conn.close();
  }
}

export async function getTask(id: string): Promise<TaskRecord | null> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<Record<string, any>>(
      `SELECT id, name, type, schedule, prompt, status,
              TO_CHAR(last_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_run,
              TO_CHAR(next_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS next_run,
              TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
       FROM tasks WHERE id = :id`,
      { id: Buffer.from(id, "hex") },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row = result.rows?.[0];
    return row ? rowToTask(row) : null;
  } finally {
    await conn.close();
  }
}

export async function listTasks(
  status?: TaskStatus
): Promise<TaskRecord[]> {
  const conn = await getConnection();
  try {
    const statusFilter = status ? "WHERE status = :status" : "";
    const binds = status ? { status } : {};
    const result = await conn.execute<Record<string, any>>(
      `SELECT id, name, type, schedule, prompt, status,
              TO_CHAR(last_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_run,
              TO_CHAR(next_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS next_run,
              TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
       FROM tasks ${statusFilter}
       ORDER BY created_at DESC`,
      binds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    return (result.rows ?? []).map(rowToTask);
  } finally {
    await conn.close();
  }
}

export async function getTasksDue(): Promise<TaskRecord[]> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<Record<string, any>>(
      `SELECT id, name, type, schedule, prompt, status,
              TO_CHAR(last_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_run,
              TO_CHAR(next_run, 'YYYY-MM-DD"T"HH24:MI:SS') AS next_run,
              TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
       FROM tasks
       WHERE status = 'active'
         AND next_run IS NOT NULL
         AND next_run <= SYSTIMESTAMP
       ORDER BY next_run ASC`,
      {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    return (result.rows ?? []).map(rowToTask);
  } finally {
    await conn.close();
  }
}

export async function updateTaskStatus(
  id: string,
  status: TaskStatus
): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.execute(
      `UPDATE tasks SET status = :status WHERE id = :id`,
      { status, id: Buffer.from(id, "hex") },
      { autoCommit: true }
    );
  } finally {
    await conn.close();
  }
}

export async function updateTaskLastRun(
  id: string,
  lastRun: Date,
  nextRun: Date | null
): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.execute(
      `UPDATE tasks SET last_run = :last_run, next_run = :next_run WHERE id = :id`,
      {
        last_run: lastRun,
        next_run: nextRun,
        id: Buffer.from(id, "hex"),
      },
      { autoCommit: true }
    );
  } finally {
    await conn.close();
  }
}

export async function logTaskRun(
  taskId: string,
  status: string,
  result: string | null,
  tokensUsed: number | null
): Promise<string> {
  const conn = await getConnection();
  try {
    const insertResult = await conn.execute<any>(
      `INSERT INTO task_run_logs (task_id, completed_at, status, result, tokens_used)
       VALUES (:task_id, SYSTIMESTAMP, :status, :result, :tokens_used)
       RETURNING id INTO :id`,
      {
        task_id: Buffer.from(taskId, "hex"),
        status,
        result,
        tokens_used: tokensUsed,
        id: { dir: oracledb.BIND_OUT, type: oracledb.BUFFER },
      },
      { autoCommit: true }
    );
    return Buffer.from(insertResult.outBinds.id[0]).toString("hex").toUpperCase();
  } finally {
    await conn.close();
  }
}

/**
 * Find or create a task by name. If an active/paused task with the same name
 * exists, update it. Otherwise create a new one.
 */
export async function upsertTaskByName(
  name: string,
  type: TaskType,
  schedule: string | null,
  prompt: string,
  nextRun: Date | null
): Promise<{ id: string; created: boolean }> {
  const conn = await getConnection();
  try {
    // Look for existing active/paused task with this name
    const existing = await conn.execute<Record<string, any>>(
      `SELECT id FROM tasks
       WHERE name = :name AND status IN ('active', 'paused')
       FETCH FIRST 1 ROW ONLY`,
      { name },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    if (existing.rows && existing.rows.length > 0) {
      const id = Buffer.from(existing.rows[0].ID).toString("hex").toUpperCase();
      await conn.execute(
        `UPDATE tasks SET type = :typ, schedule = :schedule, prompt = :prompt,
                next_run = :next_run, status = 'active'
         WHERE id = :id`,
        {
          typ: type,
          schedule,
          prompt,
          next_run: nextRun,
          id: Buffer.from(id, "hex"),
        },
        { autoCommit: true }
      );
      return { id, created: false };
    }

    // Create new
    const result = await conn.execute<any>(
      `INSERT INTO tasks (name, type, schedule, prompt, next_run)
       VALUES (:name, :typ, :schedule, :prompt, :next_run)
       RETURNING id INTO :id`,
      {
        name,
        typ: type,
        schedule,
        prompt,
        next_run: nextRun,
        id: { dir: oracledb.BIND_OUT, type: oracledb.BUFFER },
      },
      { autoCommit: true }
    );
    const id = Buffer.from(result.outBinds.id[0]).toString("hex").toUpperCase();
    return { id, created: true };
  } finally {
    await conn.close();
  }
}

/**
 * Cancel all active/paused tasks with the given name.
 */
export async function cancelTaskByName(name: string): Promise<number> {
  const conn = await getConnection();
  try {
    const result = await conn.execute(
      `UPDATE tasks SET status = 'cancelled'
       WHERE name = :name AND status IN ('active', 'paused')`,
      { name },
      { autoCommit: true }
    );
    return result.rowsAffected ?? 0;
  } finally {
    await conn.close();
  }
}

function rowToTask(row: any): TaskRecord {
  return {
    id: Buffer.from(row.ID).toString("hex").toUpperCase(),
    name: row.NAME,
    type: row.TYPE as TaskType,
    schedule: row.SCHEDULE ?? null,
    prompt: row.PROMPT,
    status: row.STATUS as TaskStatus,
    lastRun: row.LAST_RUN ?? null,
    nextRun: row.NEXT_RUN ?? null,
    createdAt: row.CREATED_AT,
  };
}
