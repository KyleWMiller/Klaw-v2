/**
 * Schema bootstrap script — run with: bun run db:schema
 *
 * Connects as SYSTEM to create the klaw user, then connects as klaw
 * to create tables. Skips objects that already exist.
 */
import oracledb from "oracledb";

const connStr = process.env.ORACLE_CONNECTION_STRING ?? "localhost:1521/FREEPDB1";
const klawPassword = process.env.ORACLE_PASSWORD;
const systemPassword = process.env.ORACLE_SYSTEM_PASSWORD ?? process.env.ORACLE_PWD;

if (!klawPassword || !systemPassword) {
  console.error(
    "Required env vars: ORACLE_PASSWORD (klaw user), ORACLE_SYSTEM_PASSWORD or ORACLE_PWD (SYSTEM user)"
  );
  process.exit(1);
}

async function execIgnoring(conn: oracledb.Connection, sql: string, ignoreCodes: number[]) {
  try {
    await conn.execute(sql);
  } catch (e: any) {
    if (ignoreCodes.includes(e.errorNum)) return;
    throw e;
  }
}

// ORA codes to ignore for idempotent DDL
const ALREADY_EXISTS = 955;  // name is already used by an existing object
const USER_EXISTS = 1920;

async function main() {
  // Step 1: Connect as SYSTEM, create klaw user
  console.log("Connecting as SYSTEM...");
  const sysConn = await oracledb.getConnection({
    user: "SYSTEM",
    password: systemPassword,
    connectString: connStr,
  });

  try {
    console.log("Creating klaw user...");
    await execIgnoring(
      sysConn,
      `CREATE USER klaw IDENTIFIED BY "${klawPassword}"`,
      [USER_EXISTS]
    );
    // Always reset password in case it changed
    await sysConn.execute(`ALTER USER klaw IDENTIFIED BY "${klawPassword}"`);
    await sysConn.execute("ALTER USER klaw QUOTA UNLIMITED ON USERS");
    await sysConn.execute("GRANT CONNECT, RESOURCE TO klaw");
    await sysConn.execute("GRANT CREATE SESSION TO klaw");
    await execIgnoring(sysConn, "GRANT CTXAPP TO klaw", []);
    console.log("klaw user ready.");
  } finally {
    await sysConn.close();
  }

  // Step 2: Connect as klaw, create tables
  console.log("Connecting as klaw...");
  const conn = await oracledb.getConnection({
    user: "klaw",
    password: klawPassword,
    connectString: connStr,
  });

  try {
    const ddl: { sql: string; ignore?: number[] }[] = [
      {
        sql: `CREATE TABLE messages (
          id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
          created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          role VARCHAR2(20) NOT NULL,
          content CLOB NOT NULL,
          session_id VARCHAR2(100),
          model VARCHAR2(50),
          metadata JSON,
          embedding VECTOR(1536, FLOAT32)
        )`,
      },
      {
        sql: `CREATE TABLE memory (
          id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
          created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          updated_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          type VARCHAR2(20) NOT NULL,
          content CLOB NOT NULL,
          confidence NUMBER(3,2) DEFAULT 1.0,
          access_count NUMBER DEFAULT 0,
          last_accessed TIMESTAMP,
          superseded_by RAW(16),
          metadata JSON,
          embedding VECTOR(1536, FLOAT32)
        )`,
      },
      {
        sql: `CREATE INDEX idx_memory_content ON memory(content) INDEXTYPE IS CTXSYS.CONTEXT`,
      },
      {
        sql: `CREATE TABLE tasks (
          id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
          created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          name VARCHAR2(200) NOT NULL,
          type VARCHAR2(20) NOT NULL,
          schedule VARCHAR2(100),
          prompt CLOB NOT NULL,
          status VARCHAR2(20) DEFAULT 'active',
          last_run TIMESTAMP,
          next_run TIMESTAMP
        )`,
      },
      {
        sql: `CREATE TABLE task_run_logs (
          id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
          task_id RAW(16) REFERENCES tasks(id),
          started_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          completed_at TIMESTAMP,
          status VARCHAR2(20),
          result CLOB,
          tokens_used NUMBER
        )`,
      },
      {
        sql: `CREATE TABLE token_usage (
          id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
          created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
          model VARCHAR2(50) NOT NULL,
          input_tokens NUMBER NOT NULL,
          output_tokens NUMBER NOT NULL,
          session_id VARCHAR2(100),
          source VARCHAR2(20) DEFAULT 'chat'
        )`,
      },
      {
        sql: `CREATE VECTOR INDEX idx_messages_embedding ON messages(embedding)
          ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE`,
      },
      {
        sql: `CREATE VECTOR INDEX idx_memory_embedding ON memory(embedding)
          ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE`,
      },
    ];

    for (const { sql, ignore } of ddl) {
      const name = sql.match(/CREATE\s+\w+(?:\s+\w+)?\s+(\S+)/i)?.[1] ?? sql.slice(0, 40);
      try {
        await conn.execute(sql);
        console.log(`  Created: ${name}`);
      } catch (e: any) {
        if (e.errorNum === ALREADY_EXISTS || (ignore && ignore.includes(e.errorNum))) {
          console.log(`  Exists:  ${name}`);
        } else {
          console.error(`  FAILED:  ${name} — ${e.message}`);
          throw e;
        }
      }
    }

    console.log("Schema ready.");
  } finally {
    await conn.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
