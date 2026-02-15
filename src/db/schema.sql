-- Klaw v2 schema — run as SYSTEM against FREEPDB1 to bootstrap,
-- then the app connects as the klaw user.

-- 1. Create klaw user (idempotent via exception handler)
DECLARE
  user_exists EXCEPTION;
  PRAGMA EXCEPTION_INIT(user_exists, -01920);
BEGIN
  EXECUTE IMMEDIATE 'CREATE USER klaw IDENTIFIED BY "PLACEHOLDER_PASSWORD"';
EXCEPTION
  WHEN user_exists THEN NULL;
END;
/

ALTER USER klaw QUOTA UNLIMITED ON USERS;
GRANT CONNECT, RESOURCE TO klaw;
GRANT CREATE SESSION TO klaw;
GRANT CTXAPP TO klaw;

-- 2. Tables (run as klaw)
-- Switch context handled by schema.ts runner

CREATE TABLE messages (
  id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
  created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  role VARCHAR2(20) NOT NULL,
  content CLOB NOT NULL,
  session_id VARCHAR2(100),
  model VARCHAR2(50),
  metadata JSON,
  embedding VECTOR(1536, FLOAT32)
);

CREATE TABLE memory (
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
);

CREATE INDEX idx_memory_content ON memory(content)
  INDEXTYPE IS CTXSYS.CONTEXT;

CREATE TABLE tasks (
  id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
  created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  name VARCHAR2(200) NOT NULL,
  type VARCHAR2(20) NOT NULL,
  schedule VARCHAR2(100),
  prompt CLOB NOT NULL,
  status VARCHAR2(20) DEFAULT 'active',
  last_run TIMESTAMP,
  next_run TIMESTAMP
);

CREATE TABLE task_run_logs (
  id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
  task_id RAW(16) REFERENCES tasks(id),
  started_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  completed_at TIMESTAMP,
  status VARCHAR2(20),
  result CLOB,
  tokens_used NUMBER
);

CREATE TABLE token_usage (
  id RAW(16) DEFAULT SYS_GUID() PRIMARY KEY,
  created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  model VARCHAR2(50) NOT NULL,
  input_tokens NUMBER NOT NULL,
  output_tokens NUMBER NOT NULL,
  session_id VARCHAR2(100),
  source VARCHAR2(20) DEFAULT 'chat'
);

CREATE VECTOR INDEX idx_messages_embedding ON messages(embedding)
  ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE;

CREATE VECTOR INDEX idx_memory_embedding ON memory(embedding)
  ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE;
