# NanoClaw — Project Analysis

> Analyzed: 2026-02-05
> Repository: ~/workspace/sp/nanoclaw
> Language: TypeScript, Node 22+

---

## 1. Core Architecture

### Entry Point & Main Flow

**Primary entry**: `src/index.ts` (867 lines) — single Node.js process

**Initialization sequence:**
```
ensureContainerSystemRunning()
  → initDatabase()
  → loadState()
  → connectWhatsApp()
    → syncGroupMetadata()
    → startSchedulerLoop()
    → startIpcWatcher()
    → startMessageLoop()
```

### Two-Process Architecture

**Host process** (`src/`) — runs on the host machine:
- Connects to WhatsApp via Baileys
- Stores messages in SQLite
- Polls for new messages (2s), due tasks (60s)
- Spawns container agents with volume mounts
- Watches IPC directories (1s) for agent requests

**Container agent** (`container/agent-runner/src/`) — runs inside containers:
- Reads input JSON from stdin
- Runs Claude Agent SDK with custom MCP tools
- Communicates back via IPC file writes to `/workspace/ipc/`

### Module Structure (~10 source files, ~1,300 LOC total)

| File | Purpose | LOC |
|------|---------|-----|
| `src/index.ts` | WhatsApp connection, message routing, IPC watcher | ~867 |
| `src/container-runner.ts` | Container spawning, volume mounts, output parsing | ~150 |
| `src/task-scheduler.ts` | Scheduled task polling and execution | ~100 |
| `src/db.ts` | SQLite schema, message/task CRUD | ~120 |
| `src/mount-security.ts` | Mount validation against external allowlist | ~80 |
| `src/config.ts` | Configuration constants | ~40 |
| `src/types.ts` | TypeScript interfaces | ~30 |
| `src/utils.ts` | JSON load/save helpers | ~20 |
| `src/logger.ts` | Pino logger setup | ~10 |
| `container/agent-runner/src/index.ts` | Agent entry, Claude SDK runner | ~200 |
| `container/agent-runner/src/ipc-mcp.ts` | MCP server with nanoclaw tools | ~150 |

### Data Flow

```
WhatsApp (Baileys messages.upsert)
  → SQLite (store/messages.db)
  → Poll loop (2s, getNewMessages)
  → Trigger check (@Andy prefix)
  → Spawn container (runContainerAgent)
  → Claude Agent SDK + IPC-MCP
  → IPC file write (/workspace/ipc/{group}/messages/*.json)
  → IPC watcher (1s poll, processIpcFiles)
  → Authorization check
  → Baileys sendMessage
  → WhatsApp
```

---

## 2. Feature Inventory

### Messaging & Interaction
- Trigger-word activation (default: `@Andy`, configurable)
- Conversation catch-up: agent sees all messages since last interaction
- Typing indicators via Baileys presence
- Response prefix: `Andy: <response>`
- Per-group context via CLAUDE.md files

### Scheduled Tasks
- `schedule_task()` — Create recurring (cron/interval) or one-time tasks
- Context modes: "group" (with chat history) or "isolated" (fresh session)
- Task lifecycle: pause, resume, cancel
- Task run logging with duration, result/error tracking

### Group Management
- `register_group()` — Add new WhatsApp groups to monitor
- Per-group isolation (filesystem, session, IPC namespace)
- "main" group (self-chat) with admin privileges
- Additional mounts via `containerConfig`

### Agent Tools (Available Inside Container)
- `Bash` — Sandboxed command execution
- `Read`, `Write`, `Edit`, `Glob`, `Grep` — File operations
- `WebSearch`, `WebFetch` — Internet access
- `mcp__nanoclaw__send_message` — Send WhatsApp messages
- `mcp__nanoclaw__schedule_task` — Create scheduled tasks
- `mcp__nanoclaw__list_tasks` — View tasks
- `mcp__nanoclaw__pause_task`, `resume_task`, `cancel_task` — Task control
- `mcp__nanoclaw__register_group` — Add new groups (main only)

### Skills (Claude Code Extensions)
- `/setup` — Install, authenticate, configure, build, start
- `/customize` — Add channels, integrations, modify behavior
- `/debug` — Container issues, logs, troubleshooting
- `/add-gmail` — Gmail integration
- `/add-parallel` — Parallel processing
- `/add-voice-transcription` — Voice-to-text
- `/convert-to-docker` — Switch from Apple Container to Docker
- `/x-integration` — X (Twitter) integration

### CLI Commands
- `npm run dev` — Run with hot reload (tsx --watch)
- `npm run build` — Compile TypeScript
- `npm run start` — Run compiled app
- `npm run auth` — WhatsApp QR authentication
- `./container/build.sh` — Rebuild container image
- `launchctl load/unload` — macOS service management

---

## 3. Key Abstractions & Design Patterns

### File-Based IPC
- Container writes JSON to `/workspace/ipc/{group}/messages/` and `tasks/`
- Host polls and processes files every 1 second
- **Atomic writes**: temp file → rename to prevent partial reads
- Unique filenames: `{timestamp}-{randomId}.json`
- Files deleted after processing

**IPC message types:**
- `type: "message"` — Send WhatsApp message
- `type: "schedule_task"` — Create task
- `type: "pause_task"`, `resume_task`, `cancel_task` — Task control
- `type: "register_group"` — Add group (main only)
- `type: "refresh_groups"` — Force metadata sync (main only)

### Container Isolation Model

Each group gets:
- **Filesystem**: `groups/{folder}/` → `/workspace/group` (working directory)
- **Session**: `data/sessions/{folder}/.claude/` → `/home/node/.claude/`
- **IPC namespace**: `data/ipc/{folder}/messages/` and `tasks/`
- **Global memory**: `groups/global/` → `/workspace/global` (main=rw, others=ro)
- **Authorization**: non-main can only send to own chats

Main group additionally gets:
- Full project access: `{PROJECT_ROOT}` → `/workspace/project`

### Polling Loops with Reconnect Guards

Pattern: boolean flags prevent duplicate loops on Baileys reconnect.
```typescript
let messageLoopRunning = false;
async function startMessageLoop() {
  if (messageLoopRunning) return;
  messageLoopRunning = true;
  while (true) {
    const messages = getNewMessages(...)
    // process...
    await sleep(POLL_INTERVAL) // 2s
  }
}
```

Three loops: message (2s), scheduler (60s), IPC watcher (1s).

### SQLite Message Storage

**Schema:**
```sql
chats (jid PK, name, last_message_time)
messages (id, chat_jid FK, sender, sender_name, content, timestamp, is_from_me)
scheduled_tasks (id PK, group_folder, chat_jid, prompt, schedule_type, schedule_value,
                 context_mode, next_run, status, created_at, ...)
task_run_logs (id, task_id FK, run_at, duration_ms, status, result, error)
```

**Bot message filtering**: Content prefix match (`ASSISTANT_NAME:%`), not `is_from_me` — since user and bot share the same WhatsApp account.

### Sentinel-Based Output Parsing
Container output uses `---NANOCLAW_OUTPUT_START---` / `---NANOCLAW_OUTPUT_END---` markers to extract JSON from mixed stdout/log output. Fallback: parse last non-empty line.

### Session Management
- Per-group sessions stored at `data/sessions/{group}/.claude/`
- Mounted into container at `/home/node/.claude/`
- Session IDs tracked in `data/sessions.json`
- Auto-compaction via Claude SDK's PreCompact hook → archives full transcript to `conversations/` directory

---

## 4. Dependencies

### Root package.json (Host Process)
| Dependency | Purpose |
|-----------|---------|
| `@whiskeysockets/baileys@^7.0.0-rc.9` | WhatsApp Web protocol |
| `better-sqlite3@^11.8.1` | Embedded SQLite database |
| `cron-parser@^5.5.0` | Cron expression parsing |
| `pino@^9.6.0` | Structured logging |
| `pino-pretty@^13.0.0` | Pretty log formatter |
| `qrcode-terminal@^0.12.0` | QR code for WhatsApp auth |
| `zod@^4.3.6` | Runtime schema validation |

### Container Agent package.json
| Dependency | Purpose |
|-----------|---------|
| `@anthropic-ai/claude-agent-sdk@0.2.29` | Core agent SDK |
| `cron-parser@^5.0.0` | Task scheduling |
| `zod@^4.0.0` | Validation |

### Container Image
- Base: `node:22-slim`
- Includes: Chromium, `agent-browser` (npm -g), `@anthropic-ai/claude-code` (npm -g)
- Non-root `node` user (uid 1000)

**Dev dependencies**: typescript, tsx, prettier

---

## 5. Configuration System

### Config Constants (`src/config.ts`)
```typescript
ASSISTANT_NAME = process.env.ASSISTANT_NAME || 'Andy'
POLL_INTERVAL = 2000          // Message polling
SCHEDULER_POLL_INTERVAL = 60000  // Task scheduling
IPC_POLL_INTERVAL = 1000      // IPC watcher
CONTAINER_IMAGE = process.env.CONTAINER_IMAGE || 'nanoclaw-agent:latest'
CONTAINER_TIMEOUT = 300000    // 5 minutes default
TRIGGER_PATTERN = /^@Andy\b/i // Case-insensitive
TIMEZONE = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone
```

### State Files
- `data/router_state.json` — Last processed timestamp, per-group agent timestamps
- `data/sessions.json` — Session IDs per group
- `data/registered_groups.json` — Group configurations (JID → name, folder, trigger, containerConfig)
- `store/auth/` — WhatsApp credentials (Baileys-managed)
- `store/messages.db` — SQLite database

### Mount Allowlist (External Security Config)
Location: `~/.config/nanoclaw/mount-allowlist.json` (outside project, never mounted into containers)
```json
{
  "allowedRoots": [{ "path": "~/projects", "allowReadWrite": true }],
  "blockedPatterns": [".ssh", ".gnupg", ".aws", "credentials"],
  "nonMainReadOnly": true
}
```

### Per-Group Memory
- `groups/global/CLAUDE.md` — Shared memory (all read, main writes)
- `groups/{folder}/CLAUDE.md` — Per-group persistent memory
- Auto-loaded by Claude Agent SDK via `settingSources: ['project']`

---

## 6. Extensibility

### Skills System
Skills are markdown files in `.claude/skills/` that teach Claude Code how to transform the installation. They are instructions, not pre-built code.

**Philosophy**: Users fork and customize via skills, not via feature PRs. Results in clean, minimal codebases tailored to each user.

Available skills: `/setup`, `/customize`, `/debug`, `/add-gmail`, `/add-parallel`, `/add-voice-transcription`, `/convert-to-docker`, `/x-integration`

### MCP Tool Extension
Container agent uses an in-process MCP server (`ipc-mcp.ts`) with custom tools. New tools can be added by:
1. Adding tool definition in `ipc-mcp.ts`
2. Adding IPC message handler in `src/index.ts`

### Container Customization
- Per-group `containerConfig` in registered_groups.json
- Additional mounts validated against external allowlist
- Custom timeouts per group

---

## 7. Strengths & Weaknesses

### Strengths

1. **Minimal, understandable codebase** — ~1,300 LOC total, entire architecture readable in under 10 minutes
2. **True OS-level isolation** — Agents run in actual Linux containers, not sandboxed processes
3. **Per-group isolation model** — Separate filesystem, session, IPC namespace per group
4. **File-based IPC** — Simple, debuggable, atomic writes, no shared memory needed
5. **Robust message handling** — Catch-up mechanism, content-based bot filtering, LID JID translation, reconnect guards
6. **Full scheduled task system** — Cron/interval/once scheduling with agent-capable tasks
7. **Security through separation** — Mount allowlist external and tamper-proof, strict privilege separation
8. **AI-native philosophy** — Setup via Claude Code, not dashboards; skills as extension mechanism
9. **Minimal dependencies** — 7 runtime deps for host, 3 for container agent
10. **Conversation archiving** — PreCompact hook archives full transcripts before context compaction

### Weaknesses

1. **Credential exposure** — Auth tokens mounted into container, discoverable by agent
2. **Single host process** — No redundancy, failover, or graceful restart for in-flight agents
3. **Polling-based architecture** — Up to 2s message detection latency, higher resource usage than event-driven
4. **SQLite as SPOF** — Single database file, no replication, no backup mechanism
5. **Container timeout handling** — Fixed timeout with SIGKILL fallback, no checkpoint/resume
6. **Limited error recovery** — Failed messages not auto-retried, task failures don't trigger alerts
7. **WhatsApp-only** — No support for other messaging platforms
8. **Agent SDK version pinned** — `@0.2.29` hardcoded, no auto-update
9. **No built-in metrics** — Relies on log reading and database queries
10. **Mount security is manual** — Allowlist maintained by user with no UI
