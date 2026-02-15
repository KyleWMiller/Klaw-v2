import oracledb from "oracledb";
import { config } from "../config.ts";

// Fetch CLOBs as strings instead of Lob objects
oracledb.fetchAsString = [oracledb.CLOB];

let pool: oracledb.Pool | null = null;

export async function getPool(): Promise<oracledb.Pool> {
  if (pool) return pool;

  pool = await oracledb.createPool({
    user: config.ORACLE_USER,
    password: config.ORACLE_PASSWORD,
    connectString: config.ORACLE_CONNECTION_STRING,
    poolMin: 1,
    poolMax: 4,
    poolIncrement: 1,
  });

  return pool;
}

export async function getConnection(): Promise<oracledb.Connection> {
  const p = await getPool();
  return p.getConnection();
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.close(0);
    pool = null;
  }
}

export async function testConnection(): Promise<void> {
  const conn = await getConnection();
  try {
    const result = await conn.execute<[string]>("SELECT 'ok' FROM dual");
    if (result.rows?.[0]?.[0] !== "ok") {
      throw new Error("Unexpected result from Oracle connection test");
    }
  } finally {
    await conn.close();
  }
}
