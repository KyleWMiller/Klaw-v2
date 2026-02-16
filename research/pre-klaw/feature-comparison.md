# Feature Comparison: OpenClaw vs NanoClaw

> Generated: 2026-02-05

Complexity estimates: **S** = small (< 1 day), **M** = medium (1-3 days), **L** = large (3+ days)

---

## Core Architecture

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Entry point** | Multi-stage: `.mjs` shim → respawn → Commander.js | Single `index.ts` with init sequence | OC over-engineered for personal use; NC's approach is cleaner |
| **Process model** | Single gateway process + embedded agent | Host process + container agent (2-process) | NC's 2-process model provides true isolation |
| **Server** | HTTP+WebSocket gateway (`hono`) | None — pure polling loops | OC's gateway needed for multi-client; NC doesn't need it |
| **CLI framework** | Commander.js (40+ commands) | None — no CLI commands | OC has massive CLI surface; NC operates via WhatsApp only |
| **Language** | TypeScript (ESM), Node 22+ | TypeScript, Node 22+ | Same language, same runtime |
| **Package manager** | pnpm (+ bun support) | npm | OC uses workspace packages; NC is flat |
| **Codebase size** | ~1,650 files, 100K+ LOC | ~10 files, ~1,300 LOC | 100x difference |

## Messaging Channels

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **WhatsApp** | Baileys (`@whiskeysockets/baileys`) [M] | Baileys (`@whiskeysockets/baileys`) [M] | Same library, same approach |
| **Telegram** | grammY framework [M] | Not supported | OC has full Telegram integration |
| **Discord** | discord.js / discord-api-types [M] | Not supported | OC has full Discord integration |
| **Slack** | @slack/bolt + @slack/web-api [M] | Not supported | OC has full Slack integration |
| **Signal** | signal-cli [M] | Not supported | OC has Signal channel |
| **iMessage** | BlueBubbles (recommended) + legacy imsg [M] | Not supported | OC supports iMessage via 2 methods |
| **Google Chat** | Chat API [M] | Not supported | OC has GChat integration |
| **MS Teams** | Extension plugin [M] | Not supported | OC has Teams via plugin |
| **Matrix** | Extension plugin [M] | Not supported | OC has Matrix via plugin |
| **WebChat** | Built-in web UI [M] | Not supported | OC has browser-based chat |
| **Channel abstraction** | Plugin-based `ChannelPlugin` interface [L] | Direct Baileys calls [S] | OC abstracts; NC calls Baileys directly |
| **Multi-channel routing** | Binding hierarchy: peer>guild>account>channel [L] | N/A — WhatsApp only | OC's routing is sophisticated but complex |

## Agent System

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Agent runtime** | Pi agent (embedded RPC mode) [L] | Claude Agent SDK (in container) [M] | Different SDKs; NC's container approach is simpler |
| **Agent isolation** | In-process with workspace isolation [M] | True OS-level container isolation [M] | NC is stronger isolation via containers |
| **Container support** | Docker sandbox for tool execution [M] | Apple Container / Docker for full agent [M] | NC runs entire agent in container; OC only sandboxes tools |
| **Multi-agent** | Full multi-agent with routing [L] | Per-group agents (implicit multi-agent) [M] | OC has explicit agent management; NC uses group-as-agent |
| **Session management** | JSONL sessions with compaction, pruning [L] | Claude SDK sessions with PreCompact archiving [S] | OC builds its own; NC leverages SDK |
| **Context management** | Token-based pruning, 3 compaction modes [L] | SDK-managed, transcript archiving on compaction [S] | OC is complex; NC delegates to SDK |
| **Tool execution** | Pi tools (bash, browser, canvas, etc.) [L] | Claude SDK built-in tools + MCP [M] | OC has custom tool framework; NC uses SDK defaults |
| **Streaming** | WebSocket event streaming to clients [M] | Not supported (batch response) [S] | OC streams to connected UIs; NC returns full result |

## Scheduled Tasks / Cron

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Cron scheduling** | Gateway-managed cron system [M] | SQLite-based scheduler with cron-parser [M] | Both support cron; **NC's is cleaner** — simpler data model |
| **Interval scheduling** | Via cron config [S] | Native interval support (milliseconds) [S] | NC has explicit interval type |
| **One-time tasks** | Via cron config [S] | Native "once" type with timestamp [S] | NC has explicit once type |
| **Task context modes** | Agent session continuation [M] | "group" (with history) or "isolated" (fresh) [S] | NC's explicit context modes are cleaner |
| **Task CRUD** | CLI commands (`openclaw cron`) [M] | MCP tools (agent manages tasks) [S] | OC: user manages via CLI; NC: agent manages via tools |
| **Task logging** | Gateway metrics [M] | SQLite task_run_logs table [S] | NC's approach is simpler and queryable |

## Configuration

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Config format** | JSON5 with Zod validation (55K+ LOC schema) [L] | Hardcoded constants + env vars [S] | OC is over-engineered; NC is intentionally minimal |
| **Config location** | `~/.openclaw/config.json` [S] | `src/config.ts` (code) + env vars [S] | OC: file-based; NC: code-based |
| **Environment substitution** | `${ENV_VAR}` in config values [M] | `process.env.X` in code [S] | OC has runtime env interpolation |
| **Config validation** | Zod schema with per-plugin hooks [L] | None (compile-time types only) [S] | OC validates at runtime; NC trusts config |
| **Config migration** | 3-phase auto-migration from v1 [L] | N/A — no versioned config [S] | OC carries migration burden |
| **Live reload** | Config hot-reload in gateway [M] | Requires process restart [S] | OC can update config without restart |
| **Per-agent config** | Full per-agent config sections [L] | Per-group CLAUDE.md + registered_groups.json [S] | NC's per-group model is simpler |
| **Config UI** | Web-based config editor with schema hints [L] | None | OC has visual config editor |

## Security

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **DM access control** | Pairing-based with allowlists [M] | Not applicable (personal use) [S] | OC designed for multi-user; NC is single-user |
| **Agent sandboxing** | Docker sandbox for tool execution [M] | Full container isolation per agent [M] | **NC's approach is stronger** — entire agent is sandboxed |
| **Credential management** | OAuth profiles, API keys, rotation [L] | Env vars mounted into container [S] | OC is sophisticated; NC is simple but less secure |
| **Mount security** | N/A | External allowlist + blocked patterns [M] | NC has explicit mount validation |
| **Device auth** | Cryptographic device identity, fingerprinting [L] | N/A | OC has device auth for mobile clients |
| **Authorization scopes** | Role-based (operator/node/mobile) [M] | Main vs non-main privilege separation [S] | OC has formal RBAC; NC uses simple trust levels |

## Plugin / Extensibility

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Plugin system** | Full manifest-based plugin system [L] | None — direct code modification [S] | OC has formal plugins; NC encourages forking |
| **Plugin loading** | Dynamic via jiti (ESM+CJS) [M] | N/A | OC has runtime plugin loading |
| **Plugin hooks** | Lifecycle and event hooks [M] | N/A | OC has hook system |
| **Plugin config** | Per-plugin config schemas [M] | N/A | OC has plugin config |
| **Skills** | Bundled/managed/workspace skills [M] | `.claude/skills/*.md` — markdown instructions [S] | Both have skills; **NC's approach is simpler** |
| **MCP tools** | Plugin-provided tools [M] | In-process MCP server with custom tools [S] | NC's MCP approach is simpler and direct |
| **Extension channels** | Plugin-based channel additions [L] | N/A — WhatsApp only | OC allows adding channels via plugins |

## User Interface

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **CLI interface** | 40+ commands with sub-commands [L] | `npm run dev/build/start/auth` only [S] | OC has massive CLI; NC has minimal scripts |
| **Setup wizard** | Interactive onboarding wizard [M] | Claude Code `/setup` skill [S] | OC: built-in wizard; NC: AI-guided setup |
| **Diagnostics** | `doctor` command [M] | Claude Code `/debug` skill [S] | Same pattern: OC builds it, NC delegates to AI |
| **Web UI** | Vite+React Control UI SPA [L] | None | OC has browser-based dashboard |
| **TUI** | Terminal UI dashboard [M] | None | OC has terminal dashboard |
| **Mobile apps** | macOS, iOS, Android [L] | None | OC has native companion apps |
| **Voice** | Voice Wake + Talk Mode (ElevenLabs) [L] | `/add-voice-transcription` skill [S] | OC: built-in; NC: optional via skill |
| **Canvas** | Live agent-driven visual workspace [L] | None | OC-unique feature |

## Infrastructure

| Feature | OpenClaw | NanoClaw | Divergence Notes |
|---------|----------|----------|-----------------|
| **Daemon mode** | systemd/launchd service [M] | launchd plist [S] | Both support background operation |
| **Database** | sqlite-vec (vector embeddings) [M] | better-sqlite3 (messages + tasks) [M] | OC uses vectors; NC uses plain SQLite |
| **Logging** | tslog (structured) [S] | pino (structured) [S] | Different loggers, similar approach |
| **Health checks** | Built-in health + presence tracking [M] | None | OC has operational health monitoring |
| **Auto-updates** | Check/install version updates [M] | None | OC can self-update |
| **Discovery** | mDNS/Bonjour via @homebridge/ciao [M] | None | OC supports local network discovery |
| **Media pipeline** | Image/audio/video processing (sharp) [L] | None (captions only) [S] | OC processes media; NC stores text only |
| **Browser automation** | playwright-core (headless) [L] | In-container agent-browser [M] | Both support browser; different approaches |
| **Message delivery** | Chunking, retries, mirroring [M] | Direct Baileys send [S] | OC has robust delivery; NC sends directly |

---

## Summary: Approach Divergence

| Dimension | OpenClaw | NanoClaw | Cleaner Approach |
|-----------|----------|----------|-----------------|
| **Philosophy** | Feature-rich product | Minimal personal tool | Depends on use case |
| **Complexity** | 100K+ LOC, 150+ deps | 1,300 LOC, 10 deps | **NanoClaw** for personal use |
| **Agent isolation** | In-process sandboxing | OS-level containers | **NanoClaw** — true isolation |
| **Configuration** | 55K LOC Zod schema | Constants + env vars | **NanoClaw** for simplicity |
| **Extensibility** | Plugin system | Skills + code modification | **NanoClaw** for personal; **OpenClaw** for ecosystem |
| **Channel support** | 13+ platforms | WhatsApp only | **OpenClaw** for breadth |
| **Task scheduling** | Gateway-managed cron | SQLite + cron-parser | **NanoClaw** — simpler data model |
| **Setup experience** | Interactive wizard | AI-guided via Claude Code | **NanoClaw** — more novel |
| **Production readiness** | Daemon, health checks, auto-update | launchd plist | **OpenClaw** for reliability |
| **Security model** | RBAC, pairing, device auth | Container isolation + mount allowlist | **NanoClaw** for isolation; **OpenClaw** for access control |
