# Klaw — Design Document

> Personal AI assistant CLI tool
> Inspired by OpenClaw (feature-rich) and NanoClaw (minimal)

---

## Design Principles

1. **NanoClaw's simplicity, OpenClaw's ambition** — Keep the codebase small and readable, but don't artificially limit capability.
2. **Container-first isolation** — Agents run in real containers, not in-process sandboxes. This is NanoClaw's biggest win.
3. **Multi-channel from day one** — Start with Telegram, but architect for adding channels without rewriting.
4. **Event-driven where possible** — Telegram (grammY) is middleware-based, eliminating NanoClaw's message polling loop. Only poll for IPC and scheduled tasks.
5. **Config as data, not code** — Unlike NanoClaw's hardcoded constants, use a proper config file. Unlike OpenClaw's 55K LOC Zod schema, keep it simple.
6. **Agent SDK, not custom runtime** — Use Claude Agent SDK directly, not a custom Pi agent runtime.
7. **CLI-first** — Have a real CLI for management, but keep it lean. No 40-command sprawl.

---

## Included Features

### From NanoClaw (keep as-is or improve)

| Feature | Why | Approach |
|---------|-----|----------|
| **Container isolation** | Best-in-class security — agents can't touch host | Docker containers with volume mounts, same as NC |
| **File-based IPC** | Simple, debuggable, works across container boundary | Atomic write (tmp→rename), unique filenames, polling |
| **Per-group isolation** | Each conversation gets own filesystem, session, IPC | Same model: `groups/{folder}/` with mount separation |
| **SQLite message storage** | Reliable, queryable, single-file | `better-sqlite3` with same schema + improvements |
| **Scheduled tasks** | Core feature — cron, interval, once types | SQLite-based scheduler with `cron-parser`, same as NC |
| **MCP tools for agent** | `send_message`, `schedule_task`, task CRUD, `complete_onboarding`, `read_logs` | In-process MCP server in container agent |
| **Conversation catch-up** | Agent sees full context since last interaction | Same SQL-based approach |
| **Sentinel output parsing** | Robust JSON extraction from mixed stdout | Start/end markers with fallback |
| **Session archiving** | PreCompact hook archives transcripts | Same approach via Claude SDK hooks |
| **Skills as markdown** | Extensibility without code changes | `.claude/skills/*.md` pattern |

### From OpenClaw (adopt the pattern, not the complexity)

| Feature | Why | Simplified Approach |
|---------|-----|-------------------|
| **Channel abstraction** | Need multi-channel without rewriting core | Simple `Channel` interface (connect, send, onMessage) — not OC's full ChannelPlugin/Dock/Registry |
| **Config file** | Better than hardcoded constants | Single JSON5 file with Zod validation — 200 LOC schema, not 55K |
| **CLI commands** | Need basic management commands | 8-10 commands max via Commander.js |
| **Daemon mode** | Must run in background | systemd (Linux) |
| **Message routing** | Route channels/groups to agents | Simplified binding: chat → agent mapping. No 5-level hierarchy |
| **Health check** | Know if the system is running | Simple `klaw status` command |
| **Cron CLI** | View/manage scheduled tasks without messaging | `klaw tasks list|pause|resume|cancel` |
| **Onboarding interview** | Agent should know the user — name, timezone, preferences, working style | Two-tier: compact profile in CLAUDE.md (~200 tokens always-on) + detailed preferences in memory system (retrieved on-demand). Not OC's full-file injection every turn |

### Klaw Originals

| Feature | Why | Approach |
|---------|-----|----------|
| **Model routing** | Claude Max 5X budget is token-based — Opus costs ~5x Haiku. Naive always-Opus exhausts 5-hour window in ~3 hours | Two-tier classifier (rule-based + Haiku fallback) routes simple→Haiku, medium→Sonnet, complex→Opus. Budget-aware degradation shifts thresholds as quota depletes. User override via `!model` prefix |

---

## Excluded Features

| Feature | From | Why Excluded |
|---------|------|-------------|
| **Gateway/WebSocket server** | OpenClaw | Adds massive complexity. No need for remote clients in personal tool |
| **Control UI (web dashboard)** | OpenClaw | Over-engineered for single user. CLI + Telegram is sufficient |
| **Mobile apps** | OpenClaw | Not needed for MVP; can add later if useful |
| **Voice Wake / Talk Mode** | OpenClaw | Nice-to-have, not essential. Can add as skill later |
| **Canvas** | OpenClaw | Agent-driven visual workspace is cool but not core |
| **Pi agent runtime** | OpenClaw | Claude Agent SDK is simpler and sufficient |
| **Plugin system** | OpenClaw | For a personal tool, code modification + skills is enough |
| **Multi-agent management** | OpenClaw | Per-group agents handle this implicitly |
| **DM pairing/allowlists** | OpenClaw | Personal tool — Telegram auth middleware restricts to owner |
| **Device auth/fingerprinting** | OpenClaw | No remote clients to authenticate |
| **Config migration** | OpenClaw | No legacy configs to migrate |
| **TUI dashboard** | OpenClaw | CLI status is sufficient |
| **Media pipeline (sharp)** | OpenClaw | Store captions only, like NanoClaw. Can add later |
| **Vector embeddings** | OpenClaw | sqlite-vec is interesting but not needed for MVP |
| **Auto-updates** | OpenClaw | `npm update -g` is fine |
| **mDNS discovery** | OpenClaw | No local network discovery needed |
| **Config UI / schema hints** | OpenClaw | Edit JSON file directly |
| **Message polling loop** | NanoClaw | grammY is event-driven via middleware — no polling needed for incoming messages |

---

## Modified Features

| Feature | Original | Modification |
|---------|----------|-------------|
| **Primary channel** | NC: WhatsApp (Baileys); OC: WhatsApp + 12 others | **Telegram (grammY)** — event-driven middleware, simpler auth (BotFather token vs QR scan), richer API (inline keyboards, commands, formatting), no reverse-engineered protocol risks |
| **Message ingestion** | NC: poll SQLite every 2s; OC: channel monitors | **Event-driven**: grammY middleware fires on every message — no polling loop. Store to SQLite on receipt, then route to agent |
| **Config system** | NC: hardcoded constants; OC: 55K LOC Zod | **Middle ground**: single `~/.klaw/config.json5` file with ~200 LOC Zod schema. Env var overrides for secrets |
| **CLI surface** | NC: none; OC: 40+ commands | **Lean CLI**: `start`, `stop`, `status`, `groups`, `tasks`, `logs`, `stats` |
| **Channel system** | NC: direct Baileys calls; OC: plugin-based ChannelPlugin | **Simple interface**: `Channel { name, connect(), send(chatId, text), onMessage(cb), disconnect() }`. Register channels in config. Start with Telegram adapter |
| **Message routing** | NC: trigger word only; OC: 5-level binding hierarchy | **Chat-based routing**: map Telegram chat ID → agent name → group folder. Private chat = admin. Trigger word per group, or always-on in private chat |
| **Auth model** | NC: WhatsApp QR scan; OC: multi-provider OAuth | **BotFather token** — create bot via @BotFather, paste token into config. Auth middleware restricts to `allowedUsers` list |
| **Container runtime** | NC: Apple Container / Docker; OC: Docker sandbox | **Docker-only** for simplicity. Apple Container can be added later. Use `--rm` for ephemeral containers |
| **Logging** | NC: pino; OC: tslog | **pino** — structured, fast, good ecosystem |
| **Error handling** | NC: silent drops; OC: inconsistent | **Consistent pattern**: Result type `{ ok: true, value } | { ok: false, error }` for operations that can fail. Log all errors. Never silently drop. grammY's `bot.catch()` for Telegram errors |
| **Mount security** | NC: external allowlist | **Keep but improve**: validate at startup, warn about missing allowlist, provide `klaw config mounts` to manage |
| **Agent response delivery** | NC: plain text prefix; OC: multi-channel chunking | **Telegram-native**: use HTML parse mode for formatting, `sendChatAction('typing')` for presence. Inline keyboards deferred — text commands and /commands are sufficient for a personal assistant |
| **Onboarding interview** | OC: BOOTSTRAP.md + IDENTITY.md + USER.md + SOUL.md + TOOLS.md injected into every turn (~5-10K tokens) | **Two-tier profile**: compact `## Profile` block in CLAUDE.md (~200 tokens, always present) + detailed preferences stored as semantic memories (retrieved on-demand when relevant). Conversational discovery via one-time bootstrap skill, not a structured wizard. `complete_onboarding` MCP tool writes results to both tiers |

---

## Architecture Decisions

### Process Model

**Two-process model** (from NanoClaw, improved with event-driven messaging):
```
Host Process (klaw)              Container Agent
├── Telegram Bot (grammY)         ├── Claude Agent SDK (model varies)
│   └── Middleware pipeline        ├── MCP tools (send, schedule, etc.)
├── Message router                 └── File-based IPC output
│   └── Model classifier
├── SQLite storage
├── Budget tracker
├── Task scheduler (poll 60s)
├── IPC watcher (poll 1s)
└── CLI commands
```

Key improvement over NanoClaw: incoming messages are event-driven (grammY middleware), not polled. Only IPC and scheduler still use polling loops.

### Module Structure

#### Source Tree (project directory)

```
klaw/
├── src/
│   ├── index.ts              # Entry point, startup sequence
│   ├── cli/
│   │   ├── program.ts        # Commander.js setup
│   │   ├── daemon.ts         # systemd unit generation & management
│   │   └── commands/
│   │       ├── start.ts      # Start (foreground or --daemon)
│   │       ├── stop.ts       # Stop (daemon-aware)
│   │       ├── status.ts     # Running state, channels, groups
│   │       ├── groups.ts     # Group management
│   │       ├── tasks.ts      # Task list/pause/resume/cancel
│   │       ├── logs.ts       # Log tailing with level filter
│   │       └── stats.ts      # Usage statistics
│   ├── channels/
│   │   ├── types.ts          # Channel interface (media, healthCheck)
│   │   ├── manager.ts        # Channel lifecycle + health delegation
│   │   └── telegram.ts       # Telegram adapter (grammY, /commands, photo/doc)
│   ├── agent/
│   │   ├── container.ts      # Container spawning & output parsing
│   │   ├── router.ts         # Message → agent routing (classifier + budget + session)
│   │   ├── classifier.ts     # Rule-based + Haiku fallback model classifier
│   │   ├── budget.ts         # 5-hour token window tracking & degradation
│   │   ├── session-monitor.ts # Per-session context depth monitoring
│   │   └── onboarding.ts     # First-run detection, profile writing, bootstrap skill
│   ├── scheduler/
│   │   └── index.ts          # Task polling & execution (with error alerts)
│   ├── ipc/
│   │   └── watcher.ts        # IPC file processing + authorization
│   ├── health/
│   │   └── monitor.ts        # Periodic Docker/DB/Telegram checks
│   ├── skills/
│   │   ├── templates.ts      # /setup, /customize, /debug skill content
│   │   └── writer.ts         # Write skills to ~/.klaw/.claude/skills/
│   ├── db/
│   │   ├── index.ts          # Database initialization
│   │   ├── messages.ts       # Message + chat CRUD
│   │   ├── tasks.ts          # Task CRUD + run logging
│   │   └── tokens.ts         # Token usage + session queries
│   ├── config/
│   │   ├── schema.ts         # Zod schema (models, budget, session, health)
│   │   └── loader.ts         # Config loading & validation
│   └── lib/
│       ├── logger.ts         # Pino setup (stdout + file via pino-roll)
│       ├── alerts.ts         # Admin Telegram alert utility
│       ├── result.ts         # Result<T, E> type
│       └── ipc-types.ts      # IPC message types
├── container/
│   ├── Dockerfile
│   ├── build.sh
│   └── agent/
│       ├── package.json
│       └── src/
│           ├── index.ts      # Agent entry point
│           └── mcp.ts        # MCP tools (send, schedule, tasks, read_logs)
├── package.json
├── tsconfig.json
└── DESIGN.md
```

#### Runtime Data (`~/.klaw/`)

```
~/.klaw/
├── config.json5              # User configuration
├── profile.json              # Onboarding result (prevents re-onboarding)
├── klaw.db                   # SQLite database (chats, messages, tasks, token_usage)
├── groups/
│   ├── global/
│   │   └── CLAUDE.md         # Global agent instructions + Profile block
│   └── main/
│       └── CLAUDE.md         # Private chat agent instructions
├── data/
│   ├── sessions/             # Per-group Claude SDK sessions
│   │   └── {group}/.claude/
│   └── ipc/                  # Per-group IPC directories
│       └── {group}/
│           ├── messages/
│           └── tasks/
├── .claude/skills/           # Extension skills (standard Claude Code convention)
│   ├── bootstrap/
│   │   └── SKILL.md          # First-run onboarding skill (template)
│   ├── setup/
│   │   └── SKILL.md          # /setup — Docker, bot creation, config walkthrough
│   ├── customize/
│   │   └── SKILL.md          # /customize — channels, groups, routing, personality
│   └── debug/
│       └── SKILL.md          # /debug — diagnostics, log checking, common issues
└── logs/                     # Pino log files
```

### Data Flow

```
Telegram Message
  → grammY middleware pipeline
  → Auth check (allowedUsers)
  → SQLite (store message)
  → Router (resolve chat → group + agent)
  → Model Classifier (rule-based → Haiku fallback → budget adjust)
  → Container Agent (spawn with selected model + mounts)
  → Claude Agent SDK + MCP tools
  → IPC File Write
  → IPC Watcher (1s poll)
  → Token Usage Log (chars/4 estimate → SQLite)
  → IPC Authorization (validate container requests — see below)
  → bot.api.sendMessage() → Telegram
```

No message polling loop — grammY's long polling handles inbound messages event-driven.

#### IPC Authorization

The container is untrusted — a compromised or misbehaving agent must not be able to send messages to arbitrary chats or perform privileged operations. The IPC watcher validates every request from the container before acting on it:

| IPC Action | Private chat agent (admin) | Group chat agent |
|------------|---------------------------|------------------|
| `send_message` to own chat | Allowed | Allowed |
| `send_message` to other chats | Allowed | **Denied** |
| `schedule_task` | Allowed | Allowed (own group only) |
| `register_group` | Allowed | **Denied** |
| `pause_task` / `resume_task` / `cancel_task` | Allowed (any) | Allowed (own group only) |
| `read_logs` | Allowed | Allowed (read-only) |

This is the same privilege model as NanoClaw (main vs non-main), adapted for Telegram: the private chat with the bot owner is the admin context, and group chats are restricted to their own scope.

### Telegram Adapter Architecture

```typescript
// src/channels/telegram.ts — grammY-based adapter

import { Bot, Context, session, SessionFlavor } from 'grammy'

interface TelegramAdapter implements Channel {
  name: 'telegram'
  bot: Bot

  async connect(config: TelegramConfig) {
    this.bot = new Bot(config.token)

    // Auth middleware — restrict to allowed users
    this.bot.use(async (ctx, next) => {
      if (config.allowedUsers.includes(ctx.from?.id)) {
        await next()
      }
      // silently ignore unauthorized users
    })

    // Route all text messages
    this.bot.on('message:text', async (ctx) => {
      this.messageHandler?.({
        chatId: String(ctx.chat.id),
        chatName: ctx.chat.title ?? ctx.chat.first_name ?? 'private',
        chatType: ctx.chat.type, // 'private' | 'group' | 'supergroup'
        senderId: String(ctx.from.id),
        senderName: ctx.from.first_name,
        text: ctx.msg.text,
        timestamp: new Date(ctx.msg.date * 1000).toISOString(),
      })
    })

    // Error handling
    this.bot.catch((err) => {
      logger.error({ err: err.error }, 'Telegram bot error')
    })

    await this.bot.start() // long polling
  }

  async send(chatId: string, message: string) {
    await this.bot.api.sendMessage(Number(chatId), message, {
      parse_mode: 'HTML',
    })
  }

  async sendPresence(chatId: string, typing: boolean) {
    if (typing) {
      await this.bot.api.sendChatAction(Number(chatId), 'typing')
    }
  }

  async disconnect() {
    this.bot.stop()
  }
}
```

### Channel Interface

```typescript
interface IncomingMessage {
  chatId: string
  chatName: string
  chatType: string          // 'private' | 'group' | 'supergroup'
  senderId: string
  senderName: string
  text: string
  timestamp: string         // ISO timestamp
  mediaType?: 'photo' | 'document'
  mediaFileId?: string
}

interface Channel {
  name: string
  connect(config: ChannelConfig): Promise<void>
  send(chatId: string, message: string): Promise<void>
  onMessage(handler: (msg: IncomingMessage) => void): void
  disconnect(): Promise<void>
  sendPresence?(chatId: string, typing: boolean): Promise<void>
  healthCheck?(): Promise<void>
}
```

Adding a new channel (WhatsApp, Discord, etc.) means implementing this interface and registering it in config.

### Config Schema

```typescript
const KlawConfig = z.object({
  assistant: z.object({
    name: z.string().default('Klaw'),
    triggerPattern: z.string().optional(),
  }),
  channels: z.object({
    telegram: z.object({
      enabled: z.boolean().default(true),
      token: z.string(),                          // BotFather token (or KLAW_TELEGRAM_TOKEN env)
      allowedUsers: z.array(z.number()),           // Telegram user IDs
      privateAlwaysOn: z.boolean().default(true),
    }),
  }),
  container: z.object({
    image: z.string().default('klaw-agent:latest'),
    timeout: z.number().default(300000),
    runtime: z.enum(['docker']).default('docker'),
  }),
  groups: z.record(z.string(), z.object({
    name: z.string(),
    folder: z.string(),
    trigger: z.string().optional(),
    mounts: z.array(MountSchema).optional(),
    timeout: z.number().optional(),
  })),
  polling: z.object({
    scheduler: z.number().default(60000),
    ipc: z.number().default(1000),
  }),
  logging: z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  }),
  models: z.object({
    default: z.enum(['haiku', 'sonnet', 'opus']).default('sonnet'),
    routing: z.object({
      enabled: z.boolean().default(true),
      haikuClassifierFallback: z.boolean().default(true),
    }),
    budget: z.object({
      enabled: z.boolean().default(true),
      yellowThreshold: z.number().default(0.5),   // % of estimated 5-hour window
      redThreshold: z.number().default(0.7),
    }),
    session: z.object({
      yellowThreshold: z.number().default(0.4),   // % of model context window
      redThreshold: z.number().default(0.6),
    }),
    ids: z.object({
      haiku: z.string().default('claude-haiku-4-5-20250929'),
      sonnet: z.string().default('claude-sonnet-4-5-20250929'),
      opus: z.string().default('claude-opus-4-6'),
    }),
  }).default({}),
  health: z.object({
    enabled: z.boolean().default(true),
    interval: z.number().default(300000),          // 5 minutes
  }),
  mounts: z.object({
    allowedRoots: z.array(MountRootSchema).default([]),
    blockedPatterns: z.array(z.string()).default(['.ssh', '.gnupg', '.aws', 'credentials']),
  }),
})
```

### Onboarding System

**Problem**: The agent needs to know who you are — name, timezone, preferences, working style — but injecting full personality files into every turn (OpenClaw's approach) wastes 5-10K tokens per interaction.

**Solution**: Two-tier profile with conversational discovery.

#### First-Run Detection

Host checks for `~/.klaw/profile.json` on every agent spawn. If missing, the agent gets a one-time bootstrap skill mounted at `.claude/skills/bootstrap.md`:

```markdown
# First Conversation

This is your first interaction with this user. Have a natural conversation
to learn about them. Don't interrogate — just talk.

Things to discover naturally:
- Their name, how they want to be addressed
- Timezone (for scheduling)
- What they're working on, what they care about
- Communication preferences (formal? casual? terse? detailed?)
- Agent personality — what should you be called? what vibe do they want?

When you've learned enough, call `complete_onboarding` with a summary.
Don't rush — if the conversation is short, that's fine. You can learn more
over time.
```

#### `complete_onboarding` MCP Tool

Available only when bootstrap skill is mounted. Takes structured output:

```typescript
interface OnboardingResult {
  user: {
    name: string
    callAs: string           // "Kevin", "Kev", etc.
    timezone: string         // "America/New_York"
    pronouns?: string
  }
  agent: {
    name: string             // what the user wants to call the agent
    vibe: string             // "direct, dry humor", "warm and detailed", etc.
  }
  preferences: string[]      // ["prefers Rust over Go", "no emojis in code", ...]
  profileBlock: string       // pre-formatted markdown for CLAUDE.md
}
```

#### What the Host Does on Receipt

1. **Writes `~/.klaw/profile.json`** — structured data, prevents re-onboarding
2. **Appends `## Profile` block to `groups/global/CLAUDE.md`** — compact summary (~200 tokens) that every future agent spawn sees via the Agent SDK's native CLAUDE.md loading:

```markdown
## Profile
- Name: Kevin | Call me: Kev | Pronouns: he/him | TZ: America/New_York
- Agent: Klaw | Vibe: direct, dry humor, no fluff
- Preferences: Rust > Go, vim keybindings, no emojis in code, terse responses
```

3. **Stores each preference as a semantic memory** (post-MVP, when memory system exists) — detailed preferences like "deploys via GitHub Actions, prefers staging→prod flow" go into the memory DB for retrieval when relevant
4. **Updates `config.json5`** with timezone (for scheduler) and agent name

#### Tier 1: Always-On Profile (MVP)

The `## Profile` block in `groups/global/CLAUDE.md` is inherited by all group CLAUDE.md files (Agent SDK reads the directory hierarchy). Cost: ~100-200 tokens per turn. This is the same mechanism already used for agent instructions — zero new context injection code.

#### Tier 2: Memory-Backed Details (Post-MVP)

When the memory system is built, detailed preferences get stored as semantic memories:

```
semantic: "User works at Acme Corp on the Anvil project"
semantic: "User prefers pino over winston for logging"
semantic: "User deploys via GitHub Actions: test → build → staging → manual prod approval"
entity:   "John — user's manager, based in London, prefers async communication"
```

These are pre-loaded into the agent via `preloaded_memories.json` only when the hybrid search (vector + FTS) finds them relevant to the current conversation. Typical cost: 0 tokens when irrelevant, ~200-500 tokens when matched.

#### Progressive Learning

Onboarding is not a one-shot event. The bootstrap skill handles the first conversation, but the agent continues learning via:

- **Agent-initiated `store_memory` calls** (post-MVP) — when the user mentions a new preference or project, the agent stores it
- **Manual profile edits** — user can edit `groups/global/CLAUDE.md` directly at any time
- **Re-onboarding** — `klaw onboard --reset` deletes `profile.json` and triggers the bootstrap skill on next message

#### Context Cost Comparison

| Scenario | OpenClaw | Klaw |
|----------|----------|------|
| Every turn (baseline) | ~5,000-10,000 tokens | ~100-200 tokens (CLAUDE.md profile) |
| When preferences are relevant | same 5-10K | +200-500 tokens (pre-loaded memories) |
| First conversation only | ~500 tokens (BOOTSTRAP.md) | ~300 tokens (bootstrap skill) |
| No memory system (MVP) | N/A | ~200 tokens (profile block has all preferences inline) |

### Model Routing

**Problem**: Claude Max 5X ($100/month) provides ~5x Pro usage measured in token consumption, not messages. Opus costs ~5x more per token than Haiku. Heavy Opus use exhausts the rolling 5-hour window in ~3 hours. Most messages don't need Opus.

**Solution**: Two-tier classifier with budget-aware degradation. Classify message complexity on the host before container spawn, pass model choice to the agent.

#### Classification Flow

```
Message arrives
  │
  ├─ Check for !model override → use specified model
  │
  ├─ Rule-based classification (0ms, handles ~70-80%)
  │   ├─ High confidence → use classified model
  │   └─ Low confidence → Haiku classifier (~200ms, ~$0.0002)
  │       └─ Returns haiku | sonnet | opus
  │
  ├─ Budget adjustment
  │   ├─ Green  → use as-is
  │   ├─ Yellow → downgrade opus→sonnet
  │   └─ Red    → downgrade all (opus→sonnet, sonnet→haiku)
  │
  └─ Spawn container with selected model
```

#### Tier 1: Rule-Based Classification

Pattern matching on the host process — zero latency, zero cost:

- **→ Haiku**: Short messages (<30 tokens), greetings, yes/no, task CRUD (`schedule`, `list`, `cancel`), simple factual questions (`what is`, `when was`), quick lookups
- **→ Opus**: Architecture/design keywords (`architect`, `evaluate`, `trade-offs`), debugging (`debug`, `diagnose`, `root cause`), code review (`review`, `audit`), long messages (>500 tokens)
- **→ Sonnet (default)**: Everything else — coding tasks, content creation, moderate analysis

Returns `confidence: 'high' | 'low'`. High confidence → use directly. Low confidence → escalate to Tier 2.

#### Tier 2: Haiku Classifier

For ambiguous messages, ask Haiku to classify. System prompt defines the three tiers; Haiku responds with one word. Cost: ~150 input + 1 output token per classification — effectively free even at scale.

The classifier receives the message plus a brief conversation summary for context (a scheduling follow-up in a coding conversation should still route to Sonnet, not Haiku).

#### Tier 3: Budget-Aware Degradation

Track estimated token usage per 5-hour window in `token_usage` SQLite table using `chars/4` estimation (same approach as memory budgeting — see [token-counting.md](research/token-counting.md)).

| Budget Level | Condition | Behavior |
|-------------|-----------|----------|
| **Green** | <50% estimated window budget | Route as classified |
| **Yellow** | 50-70% | Downgrade opus→sonnet |
| **Red** | >70% | Downgrade all (opus→sonnet, sonnet→haiku) |

Thresholds are configurable. The actual Max 5X window budget is unknown precisely — calibrate by logging all interactions for the first week, then tune based on when rate limits hit.

#### Tier 4: Session Context Monitoring

Separate from the 5-hour budget window, track estimated token depth per conversation session. Model quality degrades past ~40% context window utilization (the "dumb zone" — ref: Dex Horthy, HumanLayer, "No Vibes Allowed" talk at AI Engineer Code Summit).

| Context Level | Condition | Behavior |
|--------------|-----------|----------|
| **Green** | <40% of model context window | Route as classified |
| **Yellow** | 40-60% | Downgrade model one tier (Opus→Sonnet) |
| **Red** | >60% | Warn user to compact or start fresh session |

Context depth is estimated by summing `input_tokens_est + output_tokens_est` from `token_usage` for the current group folder since the last session reset/compaction. All current Claude models have 200K context windows, so yellow triggers at ~80K estimated tokens and red at ~120K.

This is orthogonal to budget degradation — a conversation can be in green budget but yellow context depth, or vice versa. Both checks apply independently during routing.

#### User Override

`!opus`, `!sonnet`, or `!haiku` prefix bypasses classification entirely. Always honored, even in red budget.

```
!opus What are the architectural trade-offs of event sourcing vs CRUD?
!haiku What time is it in Tokyo?
```

#### Expected Model Distribution

| Tier | Model | Typical Messages | % of Traffic |
|------|-------|-----------------|-------------|
| Simple | Haiku 4.5 | Greetings, task CRUD, quick lookups, status checks | ~40-50% |
| Medium | Sonnet 4.5 | Coding, content creation, multi-step instructions | ~35-45% |
| Complex | Opus 4.6 | Architecture, deep debugging, research synthesis | ~10-20% |

**Budget impact**: If always-Opus exhausts the window in 3 hours, this distribution should extend it to 8-12+ hours by routing the majority to models that cost 1.7x-5x less.

#### Token Usage Tracking

```sql
CREATE TABLE token_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  group_folder TEXT NOT NULL,
  model TEXT NOT NULL,                -- 'haiku' | 'sonnet' | 'opus'
  classification_reason TEXT,         -- 'short-message', 'complex-pattern', 'haiku-classifier', etc.
  input_tokens_est INTEGER,          -- chars/4 estimate
  output_tokens_est INTEGER,         -- chars/4 estimate of response
  was_overridden INTEGER DEFAULT 0,  -- user used !model prefix
  was_degraded INTEGER DEFAULT 0     -- budget degradation changed the model
);
```

This enables data-driven tuning: analyze which classifications were accurate, adjust rule patterns, and calibrate budget thresholds.

---

## Tech Stack

| Component | Choice | Rationale |
|-----------|--------|-----------|
| **Language** | TypeScript (ESM) | Same as both projects; strong typing, good tooling |
| **Runtime** | Node 25+ | Required by dependencies |
| **Package manager** | npm | Simple, no workspace packages needed |
| **CLI** | Commander.js | Proven, lightweight, same as OpenClaw |
| **Telegram** | `grammy` | Event-driven middleware, rich API, great TypeScript support. Same lib OpenClaw uses. Long polling by default, no webhooks/SSL needed |
| **Database** | `better-sqlite3` | Same as NanoClaw; synchronous, embedded, reliable |
| **Cron** | `cron-parser` | Same as NanoClaw; parse cron expressions |
| **Logging** | `pino` + `pino-pretty` + `pino-roll` | Same as NanoClaw; fast, structured. `pino-roll` for 24h log rotation |
| **Config** | `json5` + `zod` | JSON5 for readability; Zod for validation |
| **Agent SDK** | `@anthropic-ai/claude-agent-sdk` | Same as NanoClaw; official SDK. Requires `settingSources: ['project']` to read CLAUDE.md hierarchy |
| **Anthropic SDK** | `@anthropic-ai/sdk` | Host-side dependency for Haiku classifier API calls |
| **TypeScript runner** | `tsx` | Same as NanoClaw; dev mode |
| **Formatter** | `prettier` | Same as NanoClaw; simple |
| **Container** | Docker (CLI invocation) | Simpler than Apple Container; widely available |

### Why Telegram over WhatsApp

| Factor | Telegram (grammY) | WhatsApp (Baileys) |
|--------|-------------------|-------------------|
| **Auth** | BotFather token (paste into config) | QR code scan (interactive, can expire) |
| **Protocol** | Official Bot API (stable, documented) | Reverse-engineered Web protocol (can break) |
| **Architecture** | Event-driven middleware | Polling required |
| **Rich responses** | HTML/Markdown formatting, inline keyboards, commands | Plain text only |
| **Bot identity** | Separate bot account (clean separation) | Shared personal account (bot filtering needed) |
| **Group handling** | Bot added to groups, clear @mention system | Same account in all groups, prefix-based filtering |
| **Rate limits** | Official limits, well-documented | Undocumented, risk of ban |
| **Message types** | Photos, docs, locations, stickers, polls, etc. | Limited to what Baileys supports |

### Dependencies (Target: ~10 runtime deps)

```json
{
  "dependencies": {
    "@anthropic-ai/sdk": "^0.73.0",
    "grammy": "^1.39.0",
    "better-sqlite3": "^12.0.0",
    "commander": "^14.0.0",
    "cron-parser": "^5.5.0",
    "json5": "^2.2.0",
    "pino": "^10.0.0",
    "pino-pretty": "^13.0.0",
    "pino-roll": "^2.0.0",
    "zod": "^4.3.0"
  },
  "devDependencies": {
    "typescript": "^5.7.0",
    "tsx": "^4.19.0",
    "prettier": "^3.8.0",
    "@types/better-sqlite3": "^7.6.0"
  }
}
```

Container agent deps:
```json
{
  "dependencies": {
    "@anthropic-ai/claude-agent-sdk": "latest",
    "cron-parser": "^5.0.0",
    "zod": "^4.0.0"
  }
}
```

**Note**: The container agent must pass `settingSources: ['project']` to the Agent SDK to enable CLAUDE.md reading from the mounted group directory hierarchy.

Compared to NanoClaw: dropped `@whiskeysockets/baileys` (heavy, reverse-engineered) and `qrcode-terminal` (no QR auth needed). Added `grammy` (lighter, official API). Net: **fewer deps, more stable foundation**.

---

## Implemented Features

1. **Config system** — `~/.klaw/config.json5` with Zod validation, env var overrides
2. **Database** — SQLite schema (chats, messages, scheduled_tasks, task_run_logs, token_usage)
3. **Telegram channel** — grammY bot with auth middleware, /commands, photo/document handling, health checks
4. **Container agent** — Docker container spawning, volume mounts, sentinel output parsing
5. **IPC system** — File-based IPC watcher with per-group authorization
6. **MCP tools** — `send_message`, `schedule_task`, task CRUD, `complete_onboarding`, `read_logs`
7. **Onboarding** — First-run detection, bootstrap skill, `complete_onboarding` → profile block in CLAUDE.md
8. **Model routing** — Two-tier classifier (rule-based + Haiku fallback), `!model` overrides, token usage logging
9. **Budget-aware degradation** — 5-hour token window, downgrade at 50%/70% thresholds
10. **Session context monitoring** — Per-session token depth, downgrade at 40%/60% of context window
11. **Message router** — Event-driven routing, trigger detection, catch-up context, classifier + budget + session checks
12. **Task scheduler** — Poll loop (60s), cron/interval/once execution, run logging, error alerts
13. **Error recovery** — Admin Telegram alerts on container and task failures (no auto-retry)
14. **Health monitoring** — Periodic Docker/DB/Telegram checks, alert-once-per-incident pattern
15. **Skills** — `/setup`, `/customize`, `/debug` generated on `klaw start`
16. **CLI** — `start` (foreground or `--daemon`), `stop` (daemon-aware), `status`, `groups`, `tasks`, `logs`, `stats`
17. **Daemon mode** — systemd user service generation via `klaw start --daemon`
18. **Per-group isolation** — Filesystem, session, IPC namespace separation
19. **Mount security** — Allowlist validation for additional mounts
20. **Structured logging** — Pino with file transport (pino-roll 24h rotation) + stdout

## Deferred

- `klaw send` — send messages from CLI
- `klaw onboard --reset` — re-trigger onboarding
- WhatsApp and Discord channel adapters
- Telegram inline keyboards (flagged for future research)
- Semantic memory system (vector embeddings, memory retrieval)

## Non-Goals

- No web UI
- No mobile apps
- No voice features
- No plugin system
- No auto-updates
- No multi-node / remote access
- No webhook mode (long polling is fine for personal use)

---

## Questions

### Resolved

1. **Container runtime** — **Docker only.** No Apple Container abstraction. Simpler codebase, one runtime to support.
2. **Session storage** — **Claude Agent SDK sessions.** Mount `data/sessions/{group}/.claude/` into container, pass `resume: sessionId` to SDK. Near-zero effort, full agent continuity. SQLite stores messages separately for catch-up context and querying.
3. **Config location** — **`~/.klaw/`** (simple dotdir). Everything in one place — config, state, groups, database. Easier to find, back up, and inspect than XDG's split across `~/.config/`, `~/.local/share/`, `~/.cache/`.
4. **Install model** — **Local project** (`git clone` + `npm run dev`). Global install is fine later but doesn't affect containerization — only the AI agent runs in Docker, the host process always runs natively (it needs Docker access, SQLite, Telegram).
5. **Telegram bot privacy mode** — **Disabled** (via @BotFather). Bot sees all group messages for natural conversation. Trigger pattern in config controls when the bot *responds*, not what it *receives*.
6. **Onboarding approach** — **Two-tier profile, not full-file injection.** OpenClaw injects IDENTITY.md + USER.md + SOUL.md + TOOLS.md into every turn (~5-10K tokens). Klaw uses a compact `## Profile` block in CLAUDE.md (~200 tokens always-on) for core identity, with detailed preferences stored as semantic memories retrieved on-demand (post-MVP). Conversational discovery via one-time bootstrap skill — no structured wizard, no re-injection every turn.
7. **Model routing approach** — **Two-tier classifier (rule-based + Haiku), not ML router.** RouteLLM and vLLM Semantic Router need training data and infrastructure we don't have. Rule-based handles ~70-80% of messages at zero cost/latency. Haiku fallback costs ~$0.0002 per ambiguous message. Budget-aware degradation prevents hitting rate limits. `@anthropic-ai/sdk` added to host deps for Haiku classifier calls. Full research in `research/model-routing.md`.

### Open

1. **Group registration** — CLI-only (`klaw groups add`) or also via agent MCP tool (like NanoClaw's `register_group`)? MVP uses CLI-only; agent MCP tool can be added later if useful.
