# OpenClaw — Project Analysis

> Analyzed: 2026-02-05
> Repository: ~/workspace/sp/openclaw
> Language: TypeScript (ESM), Node 22+

---

## 1. Core Architecture

### Entry Points

```
openclaw.mjs (Node shim)
  → src/entry.ts (respawn with correct Node flags)
  → src/index.ts (global setup)
  → src/cli/run-main.ts (Commander.js program execution)
  → src/cli/program/build-program.ts (buildProgram())
```

Commands are registered via `src/cli/program/command-registry.ts`, implementations live in `src/commands/`.

### Module Structure (~1,650 TypeScript source files)

| Module | Purpose | File Count |
|--------|---------|------------|
| `src/cli/` | Commander.js wiring, argument parsing, sub-CLIs | ~50 |
| `src/commands/` | CLI command implementations | ~200 |
| `src/gateway/` | WebSocket control plane, RPC handlers | ~130 |
| `src/agents/` | Agent runtime, auth profiles, session management | ~450 |
| `src/config/` | Zod schemas, JSON5 config I/O, validation | ~130 |
| `src/channels/` | Channel abstractions, allowlists, gating | ~30 |
| `src/plugins/` | Plugin loading, registry, hooks | ~20 |
| `src/routing/` | Message routing, binding resolution | ~15 |
| `src/media/` | Image/audio/video pipeline | ~15 |
| `src/telegram/` | Telegram channel (grammY) | ~30 |
| `src/discord/` | Discord channel (discord.js) | ~30 |
| `src/slack/` | Slack channel (Bolt) | ~30 |
| `src/signal/` | Signal channel (signal-cli) | ~15 |
| `src/imessage/` | iMessage channel (legacy) | ~15 |
| `src/web/` | WhatsApp Web channel | ~15 |
| `extensions/` | Channel plugins (Teams, Matrix, Zalo, Voice) | ~100 |
| `ui/` | Vite+React Control UI SPA | ~80 |
| `apps/` | Native apps (macOS, iOS, Android) | ~200 |

### Data Flow

```
Inbound Message
  → Channel Monitor (telegram/whatsapp/discord/etc.)
  → Channel Manager
  → Routing Resolution (channel + account + peer → agent + session)
  → Command Queue (lane-based concurrency)
  → Pi Agent Runtime (embedded runner)
  → Tool Execution + Streaming
  → Outbound Delivery (chunking, retries, mirroring)
  → Channel Send
```

### Three-Layer Architecture

**CLI → Gateway → Channels/Agents**

- **CLI**: Commander.js surface, 40+ commands with nested sub-commands
- **Gateway** (`src/gateway/server.impl.ts`): Central control plane — HTTP+WebSocket server, channel manager, node registry, cron, discovery, plugins
- **Agent System** (`src/agents/pi-embedded-runner/run.ts`): `runEmbeddedPiAgent()` orchestrates auth/model resolution, payload building, attempt execution with failover/retries, context compaction

---

## 2. Feature Inventory

### Primary Commands
- **`agent`** — Run agent turn with message routing, thinking levels, delivery options
- **`agents`** — Multi-agent management (list, add, delete, set-identity)
- **`message send`** — Send text/media to any channel
- **`message broadcast`** — Multi-target messaging
- **`message poll`** — Create polls/reactions
- **`message thread`** — Handle threads/replies
- **`message react`** — Add reactions
- **`message read|edit|delete`** — Message CRUD
- **`message pins`** — Pin/unpin messages
- **`message permissions|search`** — Discord/Slack features

### Infrastructure Commands
- **`onboard`** — Interactive setup wizard (auth, channels, skills, daemon install)
- **`configure`** — Config editing (wizard or direct)
- **`config`** — Config CRUD (list, get, set)
- **`gateway`** — Start WebSocket gateway daemon
- **`doctor`** — Diagnostics, state integrity, migration
- **`health`** — System health snapshot
- **`status`** — Component status (detailed/summary/deep/usage modes)
- **`sessions`** — List/manage agent sessions
- **`update`** — Check/install version updates
- **`setup`** — Initial install

### Tool/Development Commands
- **`memory`** — Session memory operations
- **`skills`** — Skill management (list, run, inspect)
- **`models`** — Model configuration
- **`nodes`** — Device/node discovery
- **`browser`** — Browser state and control
- **`devices`** — Device pairing and auth
- **`cron`** — Scheduled task management
- **`hooks`** — Webhook configuration
- **`tui`** — Terminal UI dashboard
- **`security`** — Security audit
- **`logs`** — Log tailing

### Extension/Advanced
- **`sandbox`** — Sandbox info
- **`exec-approvals`** — Approve/deny tool executions
- **`webhooks`** — Webhook management
- **`pairing`** — Device/channel pairing
- **`plugins`** — Plugin discovery/management
- **`dns`** — DNS configuration
- **`completion`** — Shell completion generation

### Supported Channels (13+)
WhatsApp (Baileys), Telegram (grammY), Slack (Bolt), Discord (discord.js), Google Chat, Signal (signal-cli), BlueBubbles (iMessage), iMessage (legacy), Microsoft Teams (extension), Matrix (extension), Zalo (extension), Zalo Personal (extension), WebChat

### Companion Apps
- macOS menu bar app (SwiftUI)
- iOS app
- Android app
- Control UI (Vite+React web SPA)

---

## 3. Key Abstractions & Design Patterns

### Plugin System
- **Manifest-based**: `openclaw.plugin.json` defines ID, channels, config schema
- **Lazy loading**: Dynamic import via `jiti` for ESM/CJS
- **Hook system**: Lifecycle hooks (onload, onunload) and event hooks
- **Service registry**: Plugin-to-plugin service discovery
- **Plugin definition interface**:
  ```typescript
  type OpenClawPluginDefinition = {
    register: (ctx: PluginRegisterContext) => Promise<void>
    tools?: (ctx: PluginToolContext) => AnyAgentTool[]
    config?: { schema, defaults, uiHints }
    hooks?: [(ctx) => HookHandler]
    gatewayMethods?: [(ctx) => OpenClawPluginGatewayMethod]
    providerAuth?: ProviderPlugin
  }
  ```

### Dependency Injection
- `src/cli/deps.ts` → `createDefaultDeps()` provides channel send functions
- `createOutboundSendDeps()` maps to outbound delivery deps
- Used for test stubbing and channel abstraction

### Channel System
- **Plugin-based**: Channels implement `ChannelPlugin` interface
- **Registry pattern**: Channel metadata (ID, label, docs) in central registry
- **Dock pattern**: `ChannelDock` — stateful channel instances
- **Capabilities**: Per-channel feature matrix (send, reactions, threads, etc.)

### Multi-Agent Routing
- **Binding hierarchy**: Peer > Parent > Guild/Team > Account > Channel > Default
- **Session key derivation**: Deterministic from (agent, channel, account, peer, dmScope)
- **Identity links**: Cross-channel user linking

### Gateway Protocol
- **WebSocket-based**: JSON Schema protocol with frame validation
- **Request/Response/Event frames**: Async request-response + event streaming
- **Method-based RPC**: Named methods with scope-based authorization
- **Client roles**: operator/node/mobile with explicit scopes

### Lane/Queue System
- `src/process/command-queue.ts`: Lane-based concurrency control
- Session lane serializes runs for same session
- Global lane limits concurrent agent runs

### State Management
- Gateway state: runtime config, health cache, presence tracking
- Auth profiles: multi-profile with cooldowns, usage stats, fallback chains
- Sessions: per-agent store with context pruning, compaction, memory management

---

## 4. Dependencies (Key Runtime)

### AI/Agent
- `@mariozechner/pi-agent-core` — Pi agent runtime
- `@mariozechner/pi-ai` — AI providers
- `@mariozechner/pi-coding-agent` — Coding agent
- `@mariozechner/pi-tui` — Terminal UI for agent

### Messaging Channels
- `@whiskeysockets/baileys` — WhatsApp Web
- `grammy` — Telegram
- `discord-api-types` — Discord
- `@slack/bolt` + `@slack/web-api` — Slack
- `@line/bot-sdk` — LINE

### Infrastructure
- `commander` — CLI parsing
- `@clack/prompts` — Interactive prompts
- `chalk` — Terminal colors
- `hono` — HTTP server (gateway)
- `ws` — WebSocket
- `undici` — HTTP client

### Media/Processing
- `sharp` — Image processing
- `pdfjs-dist` — PDF reading
- `playwright-core` — Browser automation
- `linkedom` — DOM parsing

### Data
- `sqlite-vec` — Vector DB for embeddings
- `zod` — Runtime validation
- `ajv` — JSON Schema validation
- `json5` — Config parsing
- `croner` — Cron scheduling

### Utilities
- `jiti` — Dynamic import for plugins
- `tslog` — Structured logging
- `proper-lockfile` — File locking
- `qrcode-terminal` — QR codes
- `@homebridge/ciao` — mDNS/Bonjour discovery

---

## 5. Configuration System

### Config Loading
- **Path**: `~/.openclaw/config.json` or `OPENCLAW_CONFIG_PATH`
- **Format**: JSON5 (comments, trailing commas)
- **State directory**: `~/.openclaw/state/`

### Config Structure (Zod Schema, 55K+ lines)
```
OpenClawConfig {
  meta: { lastTouchedVersion, lastTouchedAt }
  wizard: { firstRun, completedSteps }
  update: { channel, checkOnStart }
  agents: { list: AgentConfig[] }
  gateway: { port, auth, remote, tls, discovery }
  channels: { telegram, whatsapp, discord, slack, signal, ... }
  models: { list: ModelProviderConfig[] }
  tools: { browser, media, nodes, sandbox }
  hooks: { [name]: HookConfig }
  plugins: { list: PluginConfig[] }
  commands: { [channel]: CommandConfig }
  cron: { [name]: CronConfig }
  skills: { list: SkillConfig[] }
  ...60+ additional sections
}
```

### Key Config Features
- **Environment substitution**: `${OPENAI_API_KEY}` with shell env fallback
- **Includes**: `${include:"path"}` for composability
- **Layered defaults**: agent-specific → global → version-based
- **Plugin validation hooks**: Per-plugin validation
- **Legacy migration**: Auto-migration from v1 config (3-phase)
- **Backup rotation**: 5 backup files (.bak, .bak.1, etc.)
- **Schema UI hints**: Labels, help text, grouping for web config editors

---

## 6. Extensibility & Plugins

### Plugin Discovery & Loading
- Built-in: `extensions/*` directory
- Package-based: npm packages with `openclaw.plugin.json`
- Dynamic import via `jiti` (ESM + CJS)
- SDK alias resolution from package root

### Plugin Capabilities
1. **Tools** — Extend agent tooling
2. **Commands** — Custom CLI/chat commands
3. **Hooks** — Lifecycle and event hooks
4. **Gateway Methods** — Custom RPC methods
5. **Provider Auth** — Model provider authentication
6. **Channels** — New messaging channels
7. **Memory** — Custom memory backends
8. **Config Schema** — Custom config sections

### Extension Channels
- `extensions/msteams` — Microsoft Teams
- `extensions/matrix` — Matrix protocol
- `extensions/zalo` — Zalo messaging
- `extensions/zalouser` — Zalo Personal
- `extensions/voice-call` — Voice call channel

---

## 7. Strengths & Weaknesses

### Strengths

1. **Comprehensive multi-channel support** — 13+ messaging platforms with unified routing and message model
2. **Type-safe configuration** — 55K+ lines of Zod schema with validation, env substitution, migration
3. **Sophisticated multi-agent routing** — Multi-level binding hierarchy, deterministic session keys, cross-channel identity linking
4. **Clean plugin architecture** — Well-defined contracts, schema validation, service registry, hooks
5. **Gateway-as-control-plane** — Single WebSocket control plane for sessions, config, events, companion apps
6. **Robust CLI** — 40+ commands, interactive wizard, diagnostics, shell completion
7. **Flexible deployment** — Embedded agent, remote gateway, TLS, daemon mode (systemd/launchd)
8. **Sophisticated auth system** — OAuth, API keys, profile rotation, cooldowns, fallback chains
9. **Production-ready infrastructure** — Health checks, presence tracking, memory compaction, auto-updates
10. **Companion apps** — macOS, iOS, Android, web UI all connected via gateway protocol

### Weaknesses

1. **Monolithic codebase complexity** — 1,650 source files, 450+ in agents alone, difficult to navigate
2. **Limited internal documentation** — Complex algorithms underdocumented (auth rotation, protocol framing, migration phases)
3. **Configuration brittleness** — 60+ config sections, multiple validation entry points, precedence unclear
4. **Dependency sprawl** — 150+ runtime deps, playwright-core adds ~50MB, native compilation (sharp)
5. **Plugin system complexity** — 6-level directory traversal for SDK discovery, opaque cache invalidation
6. **Gateway protocol versioning** — Single version constant, no negotiation, backward compatibility not enforced
7. **Error handling inconsistency** — Mix of thrown exceptions and error tuples across subsystems
8. **Memory management complexity** — Per-agent compaction with 3 modes, context pruning can silently drop content
9. **Testing infrastructure burden** — Many tests need real API keys, Docker tests add CI/CD complexity
10. **Limited observability** — No centralized metrics, text-based logging, no built-in APM
