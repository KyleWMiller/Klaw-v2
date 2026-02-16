# Klaw v2 Architecture

Personal AI assistant — Telegram bot backed by Claude Code CLI, Oracle 26ai, and Bun.

---

## High-Level Overview

Klaw v2 is a single-user personal AI assistant that runs entirely on local hardware. Telegram is the only external integration — everything else (AI processing, database, voice, scheduling) runs on the host machine.

```mermaid
graph TB
    User((User))

    subgraph Telegram["Telegram (External)"]
        TG_API[Telegram Bot API]
    end

    subgraph Host["Host Machine"]
        subgraph Bot["Bun Process"]
            TG[telegram.ts<br/>grammY Bot]
            Router[router.ts<br/>Model Selector]
            Memory[memory.ts<br/>Context Builder]
            Agent[agent.ts<br/>CLI Wrapper]
            Sched[scheduler.ts<br/>Task Runner]
            Voice[voice.ts<br/>STT + TTS]
            Media[media.ts<br/>File Handler]
        end

        subgraph CLI["Claude Code CLI (child process)"]
            Claude[Claude API]
            MCP[mcp/server.ts<br/>12 Tools]
        end

        subgraph Storage["Oracle 26ai"]
            Messages[(messages)]
            MemDB[(memory)]
            Tasks[(tasks)]
            Tokens[(token_usage)]
            RunLogs[(task_run_logs)]
        end

        subgraph LocalVoice["Voice Models (Local)"]
            Whisper[whisper.cpp<br/>STT]
            Piper[Piper TTS]
        end
    end

    User <-->|chat, voice,<br/>photos, docs| TG_API
    TG_API <--> TG
    TG --> Router
    TG --> Memory
    TG --> Voice
    TG --> Media
    Router -.->|budget check| Tokens
    Memory -.->|recall| MemDB
    TG --> Agent
    Agent <-->|spawn + stdio| CLI
    MCP <-->|read/write| Storage
    MCP -->|send_message| TG
    Sched -->|every 60s| Tasks
    Sched --> Agent
    Voice <--> Whisper
    Voice <--> Piper
    TG -.->|store| Messages
    TG -.->|log| Tokens
```

### Why This Shape?

**Claude Code CLI as agent runtime** — The Claude Agent SDK packages the full Claude Code runtime as a library. Rather than reimplement tool use, session persistence, and MCP support, Klaw calls the CLI directly with `--output-format json`. Zero library coupling, structured output, and session resume via `--resume` flag. This was a deliberate choice over building a custom agent runtime (as the predecessor "OpenClaw" did with ~100K LOC).

**Single Bun process** — Bun was chosen over Node.js for native TypeScript, built-in `.env` loading, faster startup, and `Bun.spawn` / `Bun.$` shell utilities. The entire bot runs in one process — no microservices, no message queues. This keeps the system auditable and restartable without losing state (all data lives in Oracle).

**Telegram over WhatsApp** — The predecessor "NanoClaw" used WhatsApp via a reverse-engineered protocol that could break at any time. Telegram has an official, stable Bot API with event-driven middleware (grammY), slash commands, inline keyboards, and rich formatting. No polling loops needed.

---

## Project Structure

```
src/
├── index.ts              Entry point, startup/shutdown orchestration
├── config.ts             Zod-validated environment config
├── telegram.ts           grammY bot, all message handlers
├── agent.ts              Claude Code CLI invocation + session mgmt
├── router.ts             Model classification + budget degradation
├── memory.ts             Intent tag parsing + memory context injection
├── scheduler.ts          60-second task evaluation loop
├── voice.ts              whisper.cpp transcription + Piper synthesis
├── media.ts              Temp file management + prompt building
├── mcp/
│   └── server.ts         MCP server with 12 tools (stdio transport)
└── db/
    ├── connection.ts     Oracle connection pool
    ├── schema.sql        DDL definitions
    ├── schema.ts         Schema bootstrap runner
    ├── conversations.ts  Message storage
    ├── memory.ts         Memory store/recall/forget
    ├── tokens.ts         Token usage tracking
    └── tasks.ts          Task CRUD + scheduling
```

---

## Message Flow

Every user interaction follows the same pipeline, with media-specific branches for voice, photos, and documents.

### Text Messages

```mermaid
sequenceDiagram
    participant U as User
    participant T as Telegram
    participant Bot as telegram.ts
    participant R as router.ts
    participant M as memory.ts
    participant A as agent.ts
    participant CLI as Claude Code CLI
    participant MCP as MCP Server
    participant DB as Oracle 26ai

    U->>T: Send text message
    T->>Bot: grammY message event
    Bot->>Bot: Auth check (ALLOWED_USER_ID)

    par Model Selection & Memory
        Bot->>R: selectModel(text)
        R->>DB: getUsageInWindow(5h)
        R-->>Bot: model + tier
    and
        Bot->>M: buildMemoryContext(text)
        M->>DB: Oracle Text CONTAINS() search
        M-->>Bot: compact summaries (≤2000 tokens)
    end

    Bot->>A: send(text, {model, systemPrompt, mcpConfig})
    A->>CLI: spawn claude -p "..." --model X --resume Y
    CLI->>MCP: (optional) tool calls via stdio
    MCP->>DB: store_memory / recall_memory / etc.
    CLI-->>A: JSON response {result, usage, session_id}
    A-->>Bot: ClaudeResponse

    Bot->>M: parseIntentTags(response)
    Note over M: [REMEMBER:...] → storeMemory()<br/>[GOAL:...] → storeMemory(deadline)<br/>[DONE:...] → completeGoal()

    par Post-processing
        Bot->>DB: storeMessage(user + assistant)
    and
        Bot->>DB: logTokenUsage()
    end

    Bot->>T: sendChunked(cleanText)
    T->>U: Display response
```

### Voice Messages

```mermaid
sequenceDiagram
    participant U as User
    participant T as Telegram
    participant Bot as telegram.ts
    participant V as voice.ts
    participant A as agent.ts
    participant CLI as Claude CLI

    U->>T: Send voice message (OGG/Opus)
    T->>Bot: voice message event
    Bot->>Bot: Download OGG to /tmp/klaw-media/

    Bot->>V: transcribe(oggPath)
    V->>V: ffmpeg: OGG → 16kHz mono WAV
    V->>V: whisper-cli: WAV → text
    V-->>Bot: transcription string

    Bot->>A: send(transcription, {model, memory, mcp})
    A->>CLI: spawn claude -p "..."
    CLI-->>A: JSON response
    A-->>Bot: ClaudeResponse

    Bot->>V: synthesize(responseText)
    V->>V: piper: text → WAV
    V->>V: ffmpeg: WAV → OGG/Opus
    V-->>Bot: oggPath

    alt TTS Success
        Bot->>T: sendVoice(ogg)
    else TTS Failure
        Bot->>T: sendText(response)
    end

    Bot->>Bot: cleanup temp files
    T->>U: Voice (or text fallback)
```

**Why local voice processing?** Privacy and latency. NanoClaw used cloud STT/TTS APIs, which means every voice message leaves the machine. whisper.cpp and Piper run entirely locally — no data leaves the host. The tradeoff is setup complexity and disk space (~1-2 GB for models), but for a personal assistant this is acceptable.

**Why modality matching?** Voice input gets voice output. This makes the interaction feel natural — like talking to someone rather than dictating to a text bot. The fallback to text ensures reliability if TTS fails.

### Photos & Documents

```mermaid
sequenceDiagram
    participant U as User
    participant T as Telegram
    participant Bot as telegram.ts
    participant Media as media.ts
    participant A as agent.ts
    participant CLI as Claude CLI

    U->>T: Send photo/document (+ optional caption)
    T->>Bot: photo/document event
    Bot->>Bot: Download to /tmp/klaw-media/uuid.ext

    Bot->>Media: buildMediaPrompt(filePath, {caption, type})
    Media-->>Bot: "User sent image at /tmp/... Use Read tool to view it."

    Bot->>A: send(prompt, {allowedTools: [..., "Read"]})
    Note over A: "Read" added to tool allowlist<br/>so Claude can view the file
    A->>CLI: spawn claude with Read tool enabled
    CLI->>CLI: Claude uses Read tool to view file
    CLI-->>A: JSON response (analysis)
    A-->>Bot: ClaudeResponse

    Bot->>DB: storeMessage({metadata: fileId, width, height, ...})
    Bot->>Bot: cleanup temp file
    Bot->>T: sendText(response)
    T->>U: Analysis / response
```

**Why no persistent media storage?** Telegram stores files indefinitely and provides a `file_id` for re-downloading. Storing the `file_id` in message metadata avoids duplicating storage. Claude's built-in `Read` tool handles images and PDFs natively, so no custom vision pipeline is needed.

---

## Model Routing & Budget

The router decides which Claude model handles each message, balancing response quality against token budget.

```mermaid
graph TD
    Msg[Incoming Message] --> Classify

    subgraph Classification["Tier 1: Rule-Based (0ms)"]
        Classify{Message<br/>Patterns}
        Classify -->|"short (<80 chars),<br/>simple questions"| H[Haiku]
        Classify -->|"analyze, explain,<br/>code blocks, 3+ lines"| O[Opus]
        Classify -->|"long (>300 chars)"| S[Sonnet]
        Classify -->|"everything else"| S
    end

    H --> Budget
    O --> Budget
    S --> Budget

    subgraph Degradation["Tier 2: Budget Guard"]
        Budget{Budget %<br/>in 5h window}
        Budget -->|"< 50%<br/>Green"| Use[Use Classified Tier]
        Budget -->|"50-80%<br/>Yellow"| Down1["Opus → Sonnet"]
        Budget -->|"> 80%<br/>Red"| Down2["Everything → Haiku"]
    end

    Use --> Final[Selected Model]
    Down1 --> Final
    Down2 --> Final
```

**Why rule-based classification?** Research into ML-based routers (RouteLLM, vLLM) showed they need training data and infrastructure that doesn't exist yet for a personal project. The rule-based approach handles ~70-80% of messages correctly with zero cost and zero latency. A Haiku-based fallback classifier was designed for ambiguous cases (~$0.0002 per call) but the current implementation uses heuristics only.

**Why degradation instead of rejection?** The system never refuses a message. When budget is depleted, it downgrades to a cheaper model. This means the user always gets a response — just potentially from a less capable model. The 5-hour sliding window ensures the budget resets naturally without manual intervention.

**Why the specific budget window?** 5 hours and 2M tokens was tuned for Claude Max 5X subscription usage patterns. The goal is to extend effective usage from ~3 hours (always-Opus) to 8-12+ hours across a day by routing simple messages to Haiku.

---

## Memory System

The memory system gives Claude persistent knowledge across sessions using a four-type taxonomy and progressive disclosure to minimize token overhead.

```mermaid
graph TB
    subgraph Types["Memory Types"]
        Ep[Episodic<br/><i>events, conversations</i>]
        Se[Semantic<br/><i>facts, preferences, goals</i>]
        Pr[Procedural<br/><i>workflows, how-tos</i>]
        En[Entity<br/><i>people, projects, systems</i>]
    end

    subgraph Write["Dual Write Path"]
        direction TB
        Explicit["Explicit (MCP)<br/>Agent calls store_memory()"]
        Implicit["Implicit (Intent Tags)<br/>[REMEMBER:] [GOAL:] [DONE:]"]
    end

    subgraph Search["Search & Retrieval"]
        direction TB
        Preload["Pre-load (before Claude)<br/>Keyword search → compact summaries<br/>≤ 2000 tokens in system prompt"]
        Hydrate["Hydrate (during conversation)<br/>Claude calls recall_memory(ids)<br/>Full content on demand"]
    end

    subgraph Store["Oracle 26ai"]
        MemTable[(memory table<br/>+ Oracle Text index<br/>+ VECTOR column)]
    end

    Types --> Write
    Write --> MemTable
    MemTable --> Search
    Preload -->|"summaries injected<br/>into system prompt"| Claude[Claude Code CLI]
    Claude -->|"recall_memory(ids)"| Hydrate
    Hydrate -->|"full content"| Claude
```

### Progressive Disclosure Flow

```mermaid
sequenceDiagram
    participant User
    participant Bot as telegram.ts
    participant Mem as memory.ts
    participant DB as Oracle (memory table)
    participant Claude as Claude Code CLI

    User->>Bot: "What did Sarah say about the Q3 roadmap?"

    Bot->>Mem: buildMemoryContext(userMessage)
    Mem->>DB: CONTAINS(content, 'Sarah Q3 roadmap')
    DB-->>Mem: [{id: ABC, type: episodic, content: "Met with Sarah..."}, ...]

    Mem->>Mem: Trim to summaries within 2000 token budget
    Mem-->>Bot: "## Relevant Memories\n- [episodic] ABC: Met with Sarah about Q3..."

    Bot->>Claude: send(message, {systemPrompt: memories})
    Note over Claude: Sees compact summaries,<br/>decides to hydrate

    Claude->>Claude: recall_memory(ids: ["ABC"])
    Note over Claude: Gets full content:<br/>"Meeting notes: Sarah proposed..."

    Claude-->>Bot: Full response using memory context
    Bot->>User: "Sarah proposed shifting the Q3 roadmap to..."
```

**Why four memory types?** Cognitive science distinguishes episodic (events), semantic (facts), procedural (how-to), and entity (who/what) memory. This taxonomy helps Claude store and retrieve memories with appropriate context. A goal is just a semantic memory with a `deadline` in its metadata.

**Why progressive disclosure?** OpenClaw's predecessor injected 5-10K tokens of identity/memory/context into every turn. Klaw injects ~100-500 tokens of compact summaries, and Claude hydrates specific memories on demand via MCP tools. This reduces baseline token cost by 10-50x while maintaining access to the full memory store.

**Why Oracle Text over embeddings?** Oracle 26ai supports both full-text search (CONTAINS with BM25 ranking) and vector search (VECTOR columns). The vector columns exist in the schema but aren't wired up yet — Oracle's embedding model downloads were unavailable during development. Keyword search via Oracle Text works well enough for MVP. When embeddings are available, hybrid search (BM25 + vector similarity with Reciprocal Rank Fusion) will slot in without schema changes.

### Intent Tags

Claude embeds structured tags in its responses that the bot parses and acts on:

| Tag | Action | Example |
|-----|--------|---------|
| `[REMEMBER: ...]` | Store as semantic memory | `[REMEMBER: user prefers dark mode]` |
| `[GOAL: ... \| deadline: ...]` | Store as semantic memory with deadline | `[GOAL: finish API migration \| deadline: 2026-03-15]` |
| `[DONE: <id>]` | Mark goal as completed (soft-delete) | `[DONE: ABC123DEF456...]` |

Tags are stripped from the response before sending to the user. This gives Claude a lightweight way to persist information without explicit MCP tool calls on every turn.

---

## MCP Server

The MCP (Model Context Protocol) server runs as a child process of the Claude CLI, providing 12 tools that give Claude access to Klaw's subsystems.

```mermaid
graph LR
    subgraph CLI["Claude Code CLI"]
        Claude[Claude Model]
    end

    subgraph MCP["MCP Server (stdio)"]
        direction TB
        SM[store_memory]
        RM[recall_memory]
        FM[forget_memory]
        LG[list_goals]
        CG[complete_goal]
        SendMsg[send_message]
        ST[schedule_task]
        LT[list_tasks]
        PT[pause_task]
        RT[resume_task]
        CT[cancel_task]
        SF[save_file]
    end

    subgraph Systems["Backend Systems"]
        DB[(Oracle 26ai)]
        FS[Local Filesystem]
        CB[Callback URL<br/>→ Telegram]
    end

    Claude <-->|stdio JSON-RPC| MCP
    SM & RM & FM & LG & CG --> DB
    ST & LT & PT & RT & CT --> DB
    SendMsg --> CB
    SF --> FS
```

### Tool Groups

| Group | Tools | Purpose |
|-------|-------|---------|
| **Memory** | `store_memory`, `recall_memory`, `forget_memory` | CRUD for long-term memories. Forget uses soft-delete (superseded_by pointer). |
| **Goals** | `list_goals`, `complete_goal` | Goals are semantic memories with deadline metadata. Complete = soft-delete. |
| **Messaging** | `send_message` | POST to callback URL. Used by scheduled tasks for proactive outreach. |
| **Tasks** | `schedule_task`, `list_tasks`, `pause_task`, `resume_task`, `cancel_task` | CRUD for cron/interval/once tasks. |
| **Files** | `save_file` | Copy from `/tmp/klaw-media/` to user-specified path. Validates source, creates dirs. |

**Why MCP over custom tool implementations?** MCP is the standard protocol for extending Claude's capabilities. Using it means the tools work with any MCP-compatible client, not just Klaw. The stdio transport (spawned as a child process) means the MCP server's lifecycle is tied to the Claude CLI invocation — if it crashes, the next message spawns a fresh one.

**Why `send_message` via callback URL?** Scheduled tasks run without a Telegram message context. The callback URL (`KLAW_CALLBACK_URL/send`) lets Claude proactively message the user through the bot's HTTP endpoint, decoupling task execution from Telegram's request/response cycle.

---

## Task Scheduler

The scheduler enables autonomous, time-based operations — morning briefings, periodic check-ins, and one-shot reminders.

```mermaid
graph TB
    subgraph Scheduler["scheduler.ts (60s loop)"]
        Eval[evaluate]
        Eval -->|"SELECT WHERE<br/>status='active'<br/>AND next_run ≤ now"| Due{Due tasks?}
        Due -->|No| Wait[Sleep 60s]
        Wait --> Eval
        Due -->|Yes| Exec[executeTask]
    end

    subgraph Execution["Task Execution"]
        Exec --> Spawn["agent.send(prompt)<br/>model: sonnet<br/>updateSession: false"]
        Spawn --> MCP_Tools["MCP Tools Available:<br/>send_message, store_memory,<br/>recall_memory, list_goals,<br/>complete_goal, schedule_task"]
        MCP_Tools --> Log["logTaskRun()<br/>status, result, tokens"]
    end

    subgraph Update["Post-Execution"]
        Log --> Type{task.type?}
        Type -->|cron| NextCron["next_run =<br/>cron.next()"]
        Type -->|interval| NextInt["next_run =<br/>now + seconds"]
        Type -->|once| Complete["status =<br/>'completed'"]
        NextCron --> Eval
        NextInt --> Eval
        Complete --> Eval
    end

    subgraph Commands["User Commands"]
        Briefing["/briefing 09:00"] -->|upsert| TaskDB[(tasks table)]
        Checkin["/checkin 4h"] -->|upsert| TaskDB
        TaskDB --> Eval
    end
```

### Task Types

| Type | Schedule Format | Example | Use Case |
|------|----------------|---------|----------|
| **cron** | Cron expression | `0 9 * * *` | Daily briefing at 9am |
| **interval** | Seconds | `14400` | Check-in every 4 hours |
| **once** | ISO timestamp | `2026-02-15T14:00:00` | One-time reminder |

### Built-in Task Prompts

**Morning Briefing** (`/briefing`): Claude recalls goals, recent events, upcoming deadlines, and sends a summary via `send_message`. Designed to run once daily.

**Smart Check-in** (`/checkin`): Claude evaluates whether the user needs a message right now. It only sends if there's something worthwhile — approaching deadlines, stale goals, or follow-ups. Avoids nagging.

**Why session isolation?** Tasks execute with `updateSession: false`, meaning they don't touch the user's chat session. Each task gets a fresh Claude session. This prevents a scheduled task from corrupting the multi-turn conversation context.

**Why 60-second evaluation interval?** Fine enough granularity for practical scheduling (cron expressions resolve to minutes), coarse enough to avoid unnecessary database polling. The scheduler queries for due tasks in a single SQL statement.

---

## Database Schema

Oracle 26ai provides persistent storage with full-text search (Oracle Text) and future vector search (VECTOR columns).

```mermaid
erDiagram
    messages {
        RAW id PK "SYS_GUID()"
        TIMESTAMP created_at "SYSTIMESTAMP"
        VARCHAR2 role "user | assistant"
        CLOB content
        VARCHAR2 session_id
        VARCHAR2 model "haiku | sonnet | opus"
        JSON metadata "fileId, contentType, etc."
        VECTOR embedding "1536, FLOAT32 (future)"
    }

    memory {
        RAW id PK "SYS_GUID()"
        TIMESTAMP created_at
        TIMESTAMP updated_at
        VARCHAR2 type "episodic | semantic | procedural | entity"
        CLOB content
        NUMBER confidence "0.00-1.00"
        NUMBER access_count
        TIMESTAMP last_accessed
        RAW superseded_by FK "soft-delete chain"
        JSON metadata "deadline, entity_type, etc."
        VECTOR embedding "1536, FLOAT32 (future)"
    }

    tasks {
        RAW id PK "SYS_GUID()"
        TIMESTAMP created_at
        VARCHAR2 name
        VARCHAR2 type "cron | interval | once"
        VARCHAR2 schedule "cron expr | seconds | ISO"
        CLOB prompt
        VARCHAR2 status "active | paused | cancelled | completed"
        TIMESTAMP last_run
        TIMESTAMP next_run
    }

    task_run_logs {
        RAW id PK "SYS_GUID()"
        RAW task_id FK
        TIMESTAMP started_at
        TIMESTAMP completed_at
        VARCHAR2 status "success | error"
        CLOB result
        NUMBER tokens_used
    }

    token_usage {
        RAW id PK "SYS_GUID()"
        TIMESTAMP created_at
        VARCHAR2 model
        NUMBER input_tokens
        NUMBER output_tokens
        VARCHAR2 session_id
        VARCHAR2 source "chat | task"
    }

    tasks ||--o{ task_run_logs : "has runs"
    memory ||--o| memory : "superseded_by"
```

**Why Oracle 26ai over SQLite?** Oracle was chosen for its richer query capabilities — Oracle Text for BM25 full-text search, VECTOR indexes for future embedding-based retrieval, and JSON column support for flexible metadata. SQLite would work for a v1, but Oracle is the forward path for hybrid search (keyword + vector with Reciprocal Rank Fusion).

**Why soft-delete for memories?** The `superseded_by` column creates a chain of memory versions. When a memory is updated or invalidated, it points to its replacement rather than being deleted. This preserves audit history and allows future features like memory timeline visualization. Queries filter with `WHERE superseded_by IS NULL`.

**Why VECTOR columns if embeddings aren't used yet?** The schema is prepared for hybrid search. When Oracle's embedding model pipeline is accessible (currently blocked by dead download URLs), the columns and indexes are ready. No schema migration needed — just wire up the embedding generation and search logic.

---

## Configuration

All configuration is validated at startup via Zod. The application exits immediately if validation fails.

```mermaid
graph LR
    subgraph Env[".env File (Bun auto-loads)"]
        direction TB
        Required["TELEGRAM_BOT_TOKEN<br/>TELEGRAM_ALLOWED_USER_ID<br/>ORACLE_PASSWORD"]
        Oracle["ORACLE_USER (klaw)<br/>ORACLE_CONNECTION_STRING<br/>(localhost:1521/FREEPDB1)"]
        Budget["BUDGET_WINDOW_HOURS (5)<br/>BUDGET_TOKEN_LIMIT (2M)"]
        MemCfg["PRELOAD_TOKEN_BUDGET (2000)"]
        VoiceCfg["WHISPER_CLI_PATH<br/>WHISPER_MODEL_PATH<br/>PIPER_CLI_PATH<br/>PIPER_VOICE_PATH<br/>PIPER_SPEAKER"]
    end

    subgraph Validation["config.ts (Zod)"]
        Schema[ConfigSchema.parse]
    end

    subgraph App["Application"]
        Config[config object<br/>typed & validated]
    end

    Required --> Schema
    Oracle --> Schema
    Budget --> Schema
    MemCfg --> Schema
    VoiceCfg --> Schema
    Schema -->|success| Config
    Schema -->|failure| Exit[process.exit]
```

---

## Startup & Shutdown

```mermaid
sequenceDiagram
    participant Main as index.ts
    participant Log as MCP Log Tail
    participant DB as Oracle Pool
    participant Bot as grammY Bot
    participant Sched as Scheduler

    Note over Main: main()

    Main->>Log: startMcpLogTail()
    Note over Log: Monitor /tmp/klaw-mcp.log<br/>every 200ms

    Main->>DB: testConnection()
    Note over DB: SELECT 'ok' FROM dual

    Main->>Bot: startBot()
    Note over Bot: Initialize grammY<br/>Start polling

    Main->>Sched: startScheduler()
    Note over Sched: Begin 60s eval loop

    Note over Main: Running...

    Main->>Main: SIGINT / SIGTERM

    Main->>Sched: stopScheduler()
    Main->>Log: stopLogTail()
    Main->>Bot: stopBot()
    Main->>DB: closePool()
    Main->>Main: process.exit(0)
```

The shutdown sequence is ordered to drain gracefully: stop accepting new work (scheduler, bot), then close connections (pool). The bot can be restarted at any time without data loss — all state lives in Oracle.

---

## Design Decisions Summary

| Decision | Why | Tradeoff |
|----------|-----|----------|
| **Claude Code CLI** (not custom SDK) | Zero coupling, structured JSON output, built-in MCP + session resume | Process spawn overhead per message |
| **Telegram** (not WhatsApp) | Official API, event-driven middleware, slash commands | Requires Telegram account |
| **Oracle 26ai** (not SQLite) | Oracle Text search, VECTOR indexes, JSON columns | Heavier setup (Docker container) |
| **Local voice** (not cloud APIs) | Privacy — no audio leaves the machine | ~1-2 GB models, setup complexity |
| **Budget degradation** (not rejection) | User always gets a response | Cheaper models give worse answers |
| **Progressive disclosure** (not full injection) | 10-50x fewer baseline tokens than always-on context | Claude must understand MCP recall pattern |
| **Soft-delete** (not hard delete) | Audit trail, memory versioning | Queries need `superseded_by IS NULL` filter |
| **Single-user** | No auth complexity, no multi-tenant isolation | Not suitable for shared deployments |
| **In-memory session** | Fast multi-turn without DB lookups | Lost on restart (acceptable — Oracle has history) |
| **Task isolation** | Prevent scheduled tasks from corrupting chat context | Tasks can't leverage multi-turn history |
| **MCP as child process** | Lifecycle tied to CLI invocation; crash-safe | Process spawn overhead per tool call |
| **Rule-based routing** | Zero cost, zero latency for 70-80% of messages | Less accurate than ML classifier |
| **Intent tags** | Lightweight memory persistence without explicit tool calls | Requires Claude to follow tag format |

---

## Predecessor Context

Klaw v2 synthesizes lessons from two prior projects:

| Aspect | NanoClaw (WhatsApp, ~500 LOC) | OpenClaw (~100K LOC, 13+ channels) | Klaw v2 |
|--------|-------------------------------|-------------------------------------|---------|
| **Codebase** | ~500 lines | ~1,650 files, 100K LOC | ~30 files |
| **Channel** | WhatsApp (reverse-engineered) | 13+ (Telegram, Discord, Slack...) | Telegram (official API) |
| **Agent** | Custom Pi runtime | Custom SDK + plugin system | Claude Code CLI |
| **Database** | SQLite | PostgreSQL + Redis | Oracle 26ai |
| **Isolation** | Apple Containers | Docker (basic) | Docker (hardened) |
| **Routing** | Always Sonnet | Multi-agent router | Budget-aware 3-tier |
| **Memory** | None | Identity/Soul/Tools files (5-10K tokens/turn) | Progressive disclosure (~200-500 tokens) |
| **Voice** | None | Cloud APIs | Local (whisper.cpp + Piper) |
| **Proactive** | None | None | Briefing + check-in scheduling |
| **Plugins** | None | ClawHub marketplace (341+ malicious skills found) | Hardcoded only (no supply chain risk) |

The guiding principle: **NanoClaw's simplicity with OpenClaw's ambition, minus OpenClaw's complexity.**
