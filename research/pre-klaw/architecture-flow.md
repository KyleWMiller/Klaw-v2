# Klaw Architecture Flow

A breakdown of how requests flow through Klaw — from user input to dockerized agent execution and back.

## The Analogy

Think of Klaw like a **hotel concierge service**:

- **You** (the guest) can call the front desk by phone (Telegram) or walk up in person (CLI)
- The **front desk** (host process) takes your request, figures out how complex it is, and dispatches the right staff member — a junior porter for simple asks, a senior concierge for complex ones
- Each staff member works in their own **private office** (Docker container) with only the specific documents you've authorized them to access (volume mounts to your projects)
- When they're done, they slide a note under the door (IPC file), the front desk picks it up and calls you back

---

## 1. The Big Picture

```mermaid
graph TB
    subgraph "You (Inputs)"
        TG["Telegram Bot"]
        CLI["CLI Commands"]
        SCHED["Scheduled Tasks"]
    end

    subgraph "Host Process (Node.js)"
        CM[Channel Manager]
        MR[Message Router]
        CL[Classifier]
        BG[Budget Guard]
        CS[Container Spawner]
        IPC[IPC Watcher]
        SC[Scheduler]
        DB[(SQLite DB)]
    end

    subgraph "Docker Container (Ephemeral)"
        AGT[Claude Agent SDK]
        MCP[MCP Tools]
        IPCW[IPC Writer]
    end

    subgraph "Your Projects"
        P1["~/workspace/project-a"]
        P2["~/workspace/project-b"]
    end

    TG -->|grammY webhook| CM
    CLI -->|klaw start/stop/status| MR
    CM -->|IncomingMessage| MR
    MR -->|classify| CL
    CL -->|model tier| BG
    BG -->|final model| CS
    MR -->|store msg| DB
    CS -->|docker run| AGT
    AGT -->|tool calls| MCP
    MCP -->|write JSON| IPCW
    IPCW -.->|file on disk| IPC
    IPC -->|poll 1s| DB
    IPC -->|send_message| CM
    CM -->|reply| TG
    SC -->|poll 60s| DB
    SC -->|trigger task| CS
    SCHED -.->|cron/interval| SC
    AGT -->|volume mount| P1
    AGT -->|volume mount| P2
    AGT -->|stdout sentinel| CS
    CS -->|parsed response| MR
```

---

## 2. Input Methods

Klaw accepts requests from **three sources**, each feeding into the same router:

```mermaid
graph LR
    subgraph "Telegram (Primary)"
        U1["User sends message"] --> BOT["grammY Bot<br/>Long Polling"]
        BOT --> AUTH{"Auth Check<br/>allowedUsers[]"}
        AUTH -->|allowed| MSG["Build IncomingMessage<br/>chatId, text, sender"]
        AUTH -->|denied| DROP["Ignored"]
    end

    subgraph "CLI (Admin)"
        U2["$ klaw start"] --> START["Launch host process"]
        U3["$ klaw status"] --> STATUS["Show system info"]
        U4["$ klaw groups"] --> GROUPS["Manage groups"]
    end

    subgraph "Scheduler (Automated)"
        CRON["Cron: '0 9 * * *'"] --> POLL["Poll every 60s"]
        INT["Interval: 3600000ms"] --> POLL
        ONCE["Once: ISO date"] --> POLL
        POLL --> SPAWN["Spawn container<br/>with task prompt"]
    end

    MSG --> ROUTER["Message Router"]
    SPAWN --> ROUTER
```

**Telegram** (`src/channels/telegram.ts`) is the primary interface. Messages arrive via grammY's long polling. An auth middleware checks the sender's user ID against your allowlist before anything happens.

**CLI** (`src/cli/commands/`) handles system management — starting/stopping the daemon, checking status, managing groups. It doesn't send messages to agents directly.

**Scheduled Tasks** are agent-initiated. An agent can call `schedule_task` via MCP tools, and the scheduler (`src/scheduler/index.ts`) fires them on their cron/interval/once schedule.

---

## 3. Message Routing & Model Selection

This is the brain of Klaw — it decides *which* Claude model handles your request:

```mermaid
flowchart TD
    MSG["Incoming Message"] --> RESOLVE["Resolve Group<br/>Private -> 'main'<br/>Group -> 'chat-{id}'"]
    RESOLVE --> TRIGGER{"Should Respond?"}
    TRIGGER -->|"Private chat<br/>(privateAlwaysOn)"| YES
    TRIGGER -->|"Group chat +<br/>trigger word"| YES
    TRIGGER -->|"No trigger"| IGNORE["Skip"]

    YES --> STORE["Store in SQLite"]
    STORE --> OVERRIDE{"User prefix?<br/>!haiku / !sonnet / !opus"}
    OVERRIDE -->|"!opus debug this"| FORCE["Force Opus"]
    OVERRIDE -->|No prefix| CLASSIFY

    subgraph "Rule-Based Classifier"
        CLASSIFY{"Message Analysis"}
        CLASSIFY -->|"< 30 chars<br/>or greeting"| HAIKU["Haiku"]
        CLASSIFY -->|"> 500 chars<br/>or 'architect/debug'"| OPUS["Opus"]
        CLASSIFY -->|"Everything else"| SONNET["Sonnet"]
    end

    HAIKU --> BUDGET
    SONNET --> BUDGET
    OPUS --> BUDGET
    FORCE --> BUDGET

    subgraph "Budget Guard (5-hour window)"
        BUDGET{"Token Usage %"}
        BUDGET -->|"< 50%"| KEEP["Keep selected model"]
        BUDGET -->|"50-80%"| DEGRADE1["Opus -> Sonnet"]
        BUDGET -->|"> 80%"| DEGRADE2["Opus -> Sonnet<br/>Sonnet -> Haiku"]
    end

    KEEP --> SPAWN["Spawn Container"]
    DEGRADE1 --> SPAWN
    DEGRADE2 --> SPAWN
```

Key files: `src/agent/router.ts`, `src/agent/classifier.ts`, `src/agent/budget.ts`

The **budget system** is the clever part — it tracks estimated token usage in 5-hour windows and automatically degrades to cheaper models as you approach your Claude Max quota. You can force a model with the `!opus` prefix if you really need it.

---

## 4. Container Lifecycle & Project Access

This is where agents actually *do work* on your code:

```mermaid
sequenceDiagram
    participant R as Router
    participant D as Docker
    participant A as Agent (Claude SDK)
    participant MCP as MCP Tools
    participant FS as Your Projects
    participant IPC as IPC Directory

    R->>D: docker run klaw-agent<br/>with volume mounts
    Note over D: Container starts as<br/>non-root 'agent' user

    D->>A: Read env vars:<br/>KLAW_MODEL, KLAW_PROMPT,<br/>KLAW_CONTEXT, KLAW_GROUP

    A->>A: Load CLAUDE.md hierarchy<br/>/agent/global/ (read-only)<br/>/agent/group/ (read-only)

    A->>A: Build prompt with<br/>conversation context

    loop Agent SDK Tool Loop
        A->>FS: Read/Write project files<br/>via mounted volumes
        A->>MCP: Call MCP tool<br/>(send_message, schedule_task)
        MCP->>IPC: Write JSON to<br/>/agent/ipc/messages/
        Note over IPC: Atomic write:<br/>write .tmp then rename .json
    end

    A->>D: Print response between<br/>sentinel markers
    D->>R: stdout captured

    R->>R: Parse sentinels:<br/>---KLAW_RESPONSE_START---<br/>...response...<br/>---KLAW_RESPONSE_END---

    R->>R: Send reply to Telegram<br/>Store in SQLite
```

### Volume Mounts

Volume mounts are how agents access your projects. Each group's config defines which directories to mount:

```mermaid
graph TB
    subgraph "Host Machine (~/.klaw/)"
        G_GLOBAL["groups/global/CLAUDE.md<br/>Global instructions + Profile"]
        G_GROUP["groups/main/CLAUDE.md<br/>Group-specific instructions"]
        SESSION["data/sessions/main/.claude/<br/>SDK session persistence"]
        IPC_DIR["data/ipc/main/messages/<br/>IPC message queue"]
    end

    subgraph "Docker Container"
        A_GLOBAL["/agent/global/ read-only"]
        A_GROUP["/agent/group/ read-only"]
        A_CLAUDE["/agent/.claude/ read-write"]
        A_IPC["/agent/ipc/ write"]
        A_PROJ["/projects/my-app/ read-write"]
    end

    subgraph "Your Code"
        PROJ["~/workspace/my-app/"]
    end

    G_GLOBAL -->|"-v :ro"| A_GLOBAL
    G_GROUP -->|"-v :ro"| A_GROUP
    SESSION -->|"-v"| A_CLAUDE
    IPC_DIR -->|"-v"| A_IPC
    PROJ -->|"-v (configurable rw/ro)"| A_PROJ
```

**Mount security** (`src/agent/container.ts`) validates all mounts against blocked patterns (`.ssh`, `.aws`, etc.) and optional allowlists before the container starts.

---

## 5. IPC: How the Agent Talks Back

The agent runs in an isolated container with no network access to the host. Communication happens through **file-based IPC**:

```mermaid
sequenceDiagram
    participant Agent as Agent (Container)
    participant Disk as Shared Volume<br/>/agent/ipc/messages/
    participant Watcher as IPC Watcher (Host)<br/>polls every 1s
    participant Auth as Authorization
    participant Handler as Dispatch Handler

    Agent->>Disk: writeFileSync(uuid.tmp)
    Agent->>Disk: renameSync(.tmp -> .json)
    Note over Disk: Atomic rename prevents<br/>partial reads

    Watcher->>Disk: readdir() - find *.json
    Watcher->>Disk: readFileSync(uuid.json)
    Watcher->>Auth: Authorize action

    alt Admin group (main)
        Auth->>Handler: Full access
    else Other group
        Auth->>Handler: Own chat only
        Auth-->>Watcher: Cross-chat blocked
    end

    alt send_message
        Handler->>Handler: channelManager.send()
    else schedule_task
        Handler->>Handler: createTask() in SQLite
    else complete_onboarding
        Handler->>Handler: Write profile.json<br/>Update global CLAUDE.md
    end

    Watcher->>Disk: unlinkSync(uuid.json)
```

### MCP Tools Available to Agents

Defined in `container/agent/src/mcp.ts`:

| Tool | Purpose |
|------|---------|
| `send_message` | Send a reply to the user's chat |
| `schedule_task` | Create a cron, interval, or one-time task |
| `list_tasks` | Query existing scheduled tasks |
| `pause_task` / `resume_task` / `cancel_task` | Manage task lifecycle |
| `complete_onboarding` | Submit user profile (first-run only) |

### Authorization Model

| Action | Admin (main group) | Other groups |
|--------|-------------------|--------------|
| `send_message` to own chat | Allowed | Allowed |
| `send_message` to other chats | Allowed | Blocked |
| `schedule_task` | Allowed | Own group only |
| Task CRUD | Any task | Own tasks only |
| `complete_onboarding` | Allowed | Blocked |

---

## 6. End-to-End Example

Here's what happens when you send "refactor the auth module" in Telegram:

```mermaid
sequenceDiagram
    actor You
    participant TG as Telegram
    participant Host as Host Process
    participant Docker as Docker
    participant Agent as Claude Sonnet
    participant Code as ~/workspace/my-app

    You->>TG: "refactor the auth module"
    TG->>Host: IncomingMessage
    Host->>Host: Resolve -> 'main' group
    Host->>Host: Classify -> Sonnet (> 30 chars, no opus keywords)
    Host->>Host: Budget check -> 35% used, keep Sonnet
    Host->>Host: Store message in SQLite
    Host->>Host: Build context (last 20 messages)

    Host->>Docker: docker run klaw-agent<br/>-v ~/workspace/my-app:/projects/my-app<br/>-e KLAW_MODEL=claude-sonnet-4-5<br/>-e KLAW_PROMPT="refactor the auth module"

    Docker->>Agent: Start agent with CLAUDE.md + context
    Agent->>Code: Read src/auth/*.ts
    Agent->>Code: Edit files
    Agent->>Agent: Write IPC: send_message<br/>"Refactored auth module..."

    Agent->>Docker: stdout: ---KLAW_RESPONSE_START---<br/>Done! Refactored 3 files...<br/>---KLAW_RESPONSE_END---

    Docker->>Host: Exit code 0 + stdout

    par Host processes in parallel
        Host->>Host: Parse sentinel response
        Host->>Host: Pick up IPC file (1s poll)
    end

    Host->>TG: "Done! Refactored 3 files..."
    TG->>You: Reply appears
    Host->>Host: Store response + log tokens
    Host->>Docker: Container auto-removed (--rm)
```

---

## 7. Gotcha: Containers Are Ephemeral

The biggest thing to understand: **each message spawns a fresh container that dies after responding.** The agent has no memory between messages except:

1. **Conversation context** — the host passes the last N messages as `KLAW_CONTEXT`
2. **Session persistence** — the `~/.klaw/data/sessions/{group}/.claude/` directory is mounted read-write, so the Claude SDK can persist session state between runs
3. **CLAUDE.md files** — the global and group-specific instruction files carry persistent personality and preferences

This means if an agent is mid-way through a multi-step refactor and the container times out, it starts fresh on the next message with only the conversation history and session state to go on. The agent doesn't "resume" — it rebuilds context from what's persisted on disk.

---

## Key File Reference

| Component | File | Purpose |
|-----------|------|---------|
| Telegram channel | `src/channels/telegram.ts` | grammY bot, auth, message ingestion |
| Channel interface | `src/channels/types.ts` | Abstraction for adding new channels |
| Message router | `src/agent/router.ts` | Group resolution, trigger check, dispatch |
| Model classifier | `src/agent/classifier.ts` | Rule-based model selection |
| Budget guard | `src/agent/budget.ts` | Token tracking, model degradation |
| Container spawner | `src/agent/container.ts` | Docker run, volume mounts, response parsing |
| IPC watcher | `src/ipc/watcher.ts` | Poll IPC dir, authorize, dispatch |
| Scheduler | `src/scheduler/index.ts` | Cron/interval/once task execution |
| Agent entry | `container/agent/src/index.ts` | Container entrypoint, env parsing |
| Agent SDK | `container/agent/src/agent.ts` | Claude Agent SDK integration |
| MCP tools | `container/agent/src/mcp.ts` | IPC tools exposed to agent |
| Config schema | `src/config/schema.ts` | Zod validation for config.json5 |
| Database | `src/db/index.ts` | SQLite schema and queries |
| Onboarding | `src/agent/onboarding.ts` | First-run profile setup |
| Startup | `src/cli/commands/start.ts` | Host process initialization |

## Runtime File Structure

```
~/.klaw/
├── config.json5              # User configuration
├── profile.json              # Onboarding result (prevents re-onboarding)
├── klaw.db                   # SQLite database
├── klaw.pid                  # Process ID for stop command
├── groups/
│   ├── global/
│   │   └── CLAUDE.md         # Global instructions + Profile block
│   └── main/                 # Private chat group
│       └── CLAUDE.md         # Group-specific instructions
├── data/
│   ├── sessions/
│   │   ├── main/.claude/     # Claude SDK session for 'main' group
│   │   └── chat-{id}/.claude/
│   └── ipc/
│       ├── main/
│       │   ├── messages/     # Agent->Host IPC (JSON files)
│       │   └── tasks/        # (Reserved for future use)
│       └── chat-{id}/
├── .claude/skills/
│   └── bootstrap.md          # First-run onboarding skill
└── logs/                     # Pino structured logs
```
