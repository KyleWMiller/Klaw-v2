# Klaw v2 — Rebuild Plan

## Context

Klaw v1 built a custom Anthropic SDK tool loop inside Docker containers. The security model (SELinux, `--network none`, Unix socket proxy) made it unusable in practice. Meanwhile, the Claude Agent SDK now packages Claude Code's full runtime as a library — all the tools (Read, Edit, Bash, Glob, Grep, WebSearch, WebFetch, multi-modal) come built-in. No point reimplementing them.

**Decision:** Use Claude Code CLI as the model interface — spawn `claude -p` as a subprocess per message. The CLI is Claude Code's stable public API: all tools built-in (Read, Edit, Bash, Glob, Grep, WebSearch, WebFetch), MCP support via `--mcp-config`, session persistence via `--resume`, model selection via `--model`, structured output via `--output-format json`. Zero library coupling — just a binary in PATH.

Inspired by autonomee.ai/claude-telegram-relay for the subprocess pattern, Telegram integration (grammY), voice, proactive features, and intent tags. Backed by Oracle 26ai Free for storage and vector search, with Bun as the runtime.

## Architecture

```
Telegram (grammY / Bun)
  → Auth (single user ID)
  → Router (classifier + budget guard → select model)
  → Build system prompt (profile + memory summaries + recent history)
  → spawn: claude -p "prompt"
      --model claude-{haiku|sonnet|opus}-*
      --output-format json
      --mcp-config klaw-mcp.json
      --resume $SESSION_ID
      --append-system-prompt "..."
      --allowedTools "Read,Edit,Bash,Glob,Grep,WebSearch,WebFetch"
  → Parse JSON output: { result, session_id, usage, ... }
  → Post-process: parse intent tags, strip from response
  → Send response → Telegram (chunked at 4000 chars)
  → Log tokens + conversation → Oracle 26ai
```

### Token counting & budget enforcement

The `--output-format json` response includes usage metadata (input/output tokens, model, session ID). Budget enforcement:

1. **Before spawn:** check 5-hour token window → classify message → apply budget degradation → select `--model`
2. **After spawn:** parse `usage` from JSON output → log to Oracle 26ai
3. **Per-message granularity** — sufficient for guarding a 5-hour window

## Tech Stack

| Component | Choice |
|---|---|
| Runtime | Bun |
| Agent | Claude Code CLI (`claude -p`) |
| Telegram | grammY |
| Database | Oracle 26ai Free (oracledb Thin mode) |
| Voice | whisper.cpp (local) |
| Embeddings | Shelved — see research note below |

## Project Structure

```
klaw2/
├── src/
│   ├── index.ts              # Entry point
│   ├── config.ts             # .env loading, Zod validation
│   ├── telegram.ts           # grammY bot, auth, message + voice handlers
│   ├── router.ts             # Classifier + budget → model selection
│   ├── agent.ts              # Claude CLI wrapper — spawn, parse JSON output, session mgmt
│   ├── memory.ts             # Intent tag parsing, context builder
│   ├── voice.ts              # whisper.cpp transcription (local, no cloud)
│   ├── scheduler.ts          # Task evaluation loop
│   ├── mcp/
│   │   ├── server.ts         # MCP stdio server for Klaw-specific tools
│   │   └── tools/
│   │       ├── messaging.ts  # send_message
│   │       ├── tasks.ts      # schedule/list/pause/resume/cancel tasks
│   │       └── memory.ts     # store/recall memory, goals
│   └── db/
│       ├── connection.ts     # Oracle 26ai pool
│       ├── schema.sql        # DDL
│       ├── conversations.ts  # Message CRUD + vector search
│       ├── memory.ts         # Facts/goals CRUD + semantic search
│       ├── tasks.ts          # Task CRUD
│       └── tokens.ts         # Token usage tracking
├── config/
│   └── profile.md            # User personality/preferences template
├── research/                  # Kept from v1
├── .claude/plans/             # Kept from v1
├── package.json
├── tsconfig.json
├── .env.example
└── CLAUDE.md
```

## Database Schema (Oracle 26ai)

Dedicated `klaw` schema for future integration with larger project.

```sql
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
  type VARCHAR2(20) NOT NULL,             -- 'episodic' | 'semantic' | 'procedural' | 'entity'
  content CLOB NOT NULL,
  confidence NUMBER(3,2) DEFAULT 1.0,     -- 0.00-1.00, for future decay
  access_count NUMBER DEFAULT 0,
  last_accessed TIMESTAMP,
  superseded_by RAW(16),                  -- ID of memory that replaces this one
  metadata JSON,                          -- type-specific: deadline, steps, entity_type, etc.
  embedding VECTOR(1536, FLOAT32)
);

-- Oracle Text index for keyword/BM25 search (hybrid retrieval)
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
```

## MCP Tools (src/mcp/)

Stdio MCP server configured via `--mcp-config klaw-mcp.json`. Claude Code spawns it per invocation.

| Tool | Purpose |
|---|---|
| `send_message` | Send a Telegram message |
| `schedule_task` | Create cron/interval/once task |
| `list_tasks` / `pause_task` / `resume_task` / `cancel_task` | Task lifecycle |
| `store_memory` | Store episodic/semantic/procedural/entity memory |
| `recall_memory` | Hybrid search (vector + keyword + RRF merge) |
| `forget_memory` | Supersede or delete a memory |
| `list_goals` / `complete_goal` | Goal tracking (semantic memories with deadline metadata) |

## Memory System

Based on research/memory-taxonomy.md, adapted for Oracle 26ai. Core features now, advanced (compaction, entity graph, confidence decay) deferred.

### Four memory types

| Type | What it stores | Metadata examples |
|---|---|---|
| **Episodic** | Past interactions, events | `{ "event_date": "2026-02-13" }` |
| **Semantic** | Facts, preferences, goals | `{ "category": "preference", "deadline": "2026-03-01" }` |
| **Procedural** | Workflows, action patterns | `{ "trigger": "deploy", "steps": ["test","build","push"] }` |
| **Entity** | People, projects, systems | `{ "entity_type": "person", "name": "John" }` |

Goals are semantic memories with a `deadline` in metadata. Intent tags (`[REMEMBER:]`, `[GOAL:]`, `[DONE:]`) map to these types post-processing.

### Search (keyword-only, vector deferred)

`recall_memory` uses Oracle Text keyword search (`CONTAINS()` / `SCORE()`):
1. **Keyword search** — `CONTAINS(content, query, 1) > 0`, ordered by `SCORE(1) DESC`
2. **Fallback** — if query is empty or Oracle Text fails, returns most recent memories by `updated_at`

Filters: exclude superseded (`superseded_by IS NULL`), optional type filter. Return top N.

**Deferred until embeddings available:** vector similarity search, hybrid RRF merge, deduplication gate.

### Progressive disclosure

Before each `claude -p` invocation:
1. Run keyword search against user's message
2. Retrieve top memories as **summaries only** (id, type, one-line preview)
3. Inject summaries into the system prompt (within `preloadTokenBudget: 2000`)
4. Agent calls `recall_memory(ids: [...])` to hydrate full content for specific memories it needs

### Dual write strategy

1. **MCP tools (explicit):** Agent calls `store_memory` with type, content, metadata
2. **Intent tags (implicit):** Post-process responses for `[REMEMBER:]` → semantic, `[GOAL:]` → semantic+deadline, `[DONE:]` → complete goal. Strip tags before sending to Telegram.

### Deferred (future iterations)

- **Compaction:** Weekly summarization of old episodic memories, episodic→semantic promotion
- **Confidence decay:** Memories never accessed gradually lose confidence
- **Entity relations:** Oracle Property Graph for relationship triples
- **Audit trail:** memory_log table for debugging memory operations

## Budget-Aware Routing (src/router.ts)

```
Classifier:
  Short/simple → Haiku
  Medium/general → Sonnet
  Complex/analytical → Opus

Budget (5-hour window):
  <50% → classified model
  50-80% → Opus→Sonnet
  >80% → everything Haiku
```

Model ID passed directly via `--model claude-{tier}-*`.

## Implementation Phases

### Phase 1: Foundation
- Bun project setup (package.json, tsconfig.json, .env)
- Oracle 26ai Docker container (persistent volume, docker run)
- Oracle 26ai connection (oracledb Thin mode)
- Schema creation (klaw user + tables)
- grammY bot with single-user auth
- Config loading (Zod)

### Phase 2: Agent Core
- Claude CLI wrapper (spawn `claude -p`, parse JSON output)
- MCP server with `send_message` tool + `klaw-mcp.json` config
- End-to-end: Telegram → spawn claude → response → Telegram
- Session resume (`--resume SESSION_ID`, stored per-user)

### Phase 3: Routing + Budget
- Rule-based classifier
- Budget tracker (5-hour window)
- Token logging (hook or streamed usage)
- Model degradation pipeline

### Phase 4: Memory ✅ (keyword-only, embeddings shelved)
- ~~Embedding generation~~ — shelved (see research note)
- Conversation storage (without embeddings)
- Memory CRUD with 4-type taxonomy (episodic/semantic/procedural/entity)
- Oracle Text index for keyword search (`CONTAINS()` / `SCORE()`)
- Keyword search with recency fallback (hybrid search deferred until embeddings available)
- ~~Deduplication gate~~ — deferred until embeddings available
- Progressive disclosure: pre-load summaries into system prompt, hydrate on demand via MCP
- MCP tools: store_memory, recall_memory, forget_memory, list_goals, complete_goal
- Intent tag parsing ([REMEMBER:] → semantic, [GOAL:] → semantic+deadline, [DONE:] → complete)
- Token-budgeted context enrichment (preloadTokenBudget)

### Phase 5: Scheduler + Tasks ✅
- Task CRUD (src/db/tasks.ts — create, get, list, getTasksDue, updateStatus, updateLastRun, logTaskRun)
- Scheduler loop (src/scheduler.ts — 60s eval, cron/interval/once support via cron-parser v5)
- MCP tools: schedule_task, list_tasks, pause_task, resume_task, cancel_task
- Task run logging (task_run_logs table — success/error status, result, tokens_used)
- agent.ts: updateSession option to prevent task runs from corrupting chat session

### Phase 6: Voice + Proactive ✅
- whisper.cpp STT (src/voice.ts — ffmpeg OGG→WAV, whisper-cli transcription)
- Piper TTS (src/voice.ts — piper WAV synthesis, ffmpeg WAV→OGG)
- Modality matching: voice in → voice out, text fallback on TTS failure
- Voice handler in Telegram (src/telegram.ts — download, transcribe, process, synthesize, send)
- Automated setup script (scripts/setup-voice.sh — whisper.cpp build + Piper download, idempotent)
- /briefing command (cron task, daily morning briefing with goals/deadlines)
- /checkin command (interval task, smart check-in — Claude decides whether to reach out)
- Task upsert helpers (src/db/tasks.ts — upsertTaskByName, cancelTaskByName)
- Voice customization docs (docs/voice.md — voice selection, multi-speaker, preview)

## New Repo Setup

New clean repo at `~/workspace/klaw2`. Copy over from Klaw v1:
- `research/` — security reviews, design docs, comparisons
- `.claude/plans/` — planning docs (including this plan)

Everything else is built from scratch: `src/`, `package.json`, `tsconfig.json`, `CLAUDE.md`.

## Verification

1. **Phase 1:** Docker container running, `bun run src/index.ts` starts, connects to Oracle, bot responds to /start
2. **Phase 2:** Telegram message → Claude response → Telegram reply, session resumes on next message
3. **Phase 3:** Simple → Haiku, complex → Opus; budget degrades at thresholds
4. **Phase 4:** store_memory persists, recall_memory returns relevant results, intent tags parsed and stripped
5. **Phase 5:** schedule_task creates task, scheduler fires it, result sent to Telegram
6. **Phase 6:** Voice message transcribed → processed normally; check-in fires at scheduled time

## Prerequisites & Setup

### Oracle 26ai Free (Docker)
- Image: `container-registry.oracle.com/database/free:latest` (Full, ~3.6 GB)
  - No `docker login` required — free image, public pull
  - Must use Full image, not Lite — Lite lacks Oracle Text (needed for keyword/BM25 search)
- Run:
  ```bash
  docker run -d --name oracle-ai-db \
    -p 1521:1521 \
    -e ORACLE_PWD=YourPassword123 \
    -v oracle-ai-data:/opt/oracle/oradata \
    container-registry.oracle.com/database/free:latest
  ```
- Port: 1521 (Oracle Listener) — only exposed port
- Persistent volume: named Docker volume `oracle-ai-data` at `/opt/oracle/oradata`
  - Named volume is prepopulated from image = fast startup (seconds)
  - Survives container restarts/recreates
  - Host directory mount with empty dir triggers fresh DB setup (~10 min) — avoid
- Pre-built database: PDB `FREEPDB1`, charset AL32UTF8, archivelog + force logging on by default
- Ready when: `docker ps` STATUS shows `(healthy)`
- Password: set via `-e ORACLE_PWD=`, or auto-generated random if omitted
- Change password later: `docker exec oracle-ai-db ./setPassword.sh <new_password>`
- Connect via `oracledb` Thin mode (pure JS, no Oracle Client needed): `oracledb.getConnection({ connectString: 'localhost:1521/FREEPDB1', ... })`
- Startup scripts: mount at `/opt/oracle/scripts/startup` (runs after each start, supports .sh and .sql)
  - Setup scripts (`/opt/oracle/scripts/setup`) do NOT run with pre-built DB
- Ref: https://container-registry.oracle.com/ords/ocr/ba/database/free

### whisper.cpp
- Build: `cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j$(nproc)`
- Binary: `build/bin/whisper-cli` → copy to `/usr/local/bin/`
- Model: `sh ./models/download-ggml-model.sh small.en` → `~/.klaw2/models/ggml-small.en.bin`
- `small.en` (466MB) — sweet spot for quality vs speed on CPU (1-5s for 5-60s clips)
- Accepts 16-bit 16kHz mono WAV only — Telegram OGG/Opus needs ffmpeg conversion first
- Pipeline: `ffmpeg -y -i voice.ogg -ar 16000 -ac 1 -c:a pcm_s16le voice.wav` → `whisper-cli -m model -f voice.wav --no-timestamps`
- Ref: https://github.com/ggml-org/whisper.cpp

### Claude Code CLI
- `claude -p "prompt"` with `--output-format json` returns `{ result, session_id, ... }`
- `--model claude-{haiku-4-5|sonnet-4-5|opus-4-6}` for budget routing
- `--mcp-config klaw-mcp.json` for custom tools
- `--resume SESSION_ID` for multi-turn
- `--append-system-prompt "..."` for memory/profile injection
- `--allowedTools "Read,Edit,Bash,..."` for tool whitelist

### Bun
- `curl -fsSL https://bun.sh/install | bash`
- Native TypeScript, no build step needed for dev

## Open Questions

- `--output-format json`: verified — returns `{ result, session_id, is_error, total_cost_usd, usage: { input_tokens, output_tokens } }`

## Research Note: Embeddings (Shelved)

Embeddings are shelved for now. Here's what was discovered:

- **Oracle DBMS_VECTOR** can run in-database embeddings via `VECTOR_EMBEDDING(model_name USING content AS data)` — no external API needed
- **But** it requires an "augmented" ONNX model loaded via `DBMS_VECTOR.LOAD_ONNX_MODEL`
- Oracle's pre-built augmented model download URL (Object Storage) returns 404 — appears dead as of Feb 2026
- Converting a raw HuggingFace model (e.g. all-MiniLM-L12-v2) to Oracle's augmented format requires **OML4Py** (Oracle Machine Learning for Python), which needs Python 3.12 and a complex setup
- **OpenAI embeddings** work but add an external dependency and cost
- **Decision:** Shelve embeddings entirely. Memory system uses Oracle Text keyword search (`CONTAINS()` / `SCORE()`) for now. When embeddings become easier to set up (Oracle fixes download links, or a simpler conversion path exists), add vector search + RRF hybrid + dedup gate.
- **Schema ready:** The `embedding VECTOR(1536, FLOAT32)` columns and vector indexes exist in the schema — just unused until embeddings are wired up
