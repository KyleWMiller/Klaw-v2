<p align="center">
  <img src="assets/Klawv2.jpg" alt="Klaw v2" width="400" />
</p>

<h1 align="center">Klaw v2</h1>

<p align="center">
  Personal AI assistant — Telegram bot backed by Claude Code CLI, Oracle 26ai, and Bun.
</p>

---

A single-user AI assistant that runs entirely on your own hardware. Telegram is the only external service — everything else (AI agent, database, voice processing, task scheduling) runs locally.

**What it does:**
- Chat with Claude through Telegram (text, voice, photos, documents)
- Remember things across sessions with a persistent memory system
- Schedule daily briefings and periodic check-ins
- Route messages to the right model tier to stretch your budget
- Process voice locally — nothing leaves your machine

## Prerequisites

- [Bun](https://bun.sh) (v1.0+)
- [Docker](https://docs.docker.com/get-docker/) (for Oracle 26ai)
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated
- A [Telegram Bot Token](https://core.telegram.org/bots#botfather)

## Quick Start

```bash
# Clone and install
git clone <repo-url> && cd klaw2
bun install

# Start Oracle 26ai
docker run -d --name oracle-ai-db -p 1521:1521 \
  -e ORACLE_PWD=YourPassword123 \
  -v oracle-ai-data:/opt/oracle/oradata \
  container-registry.oracle.com/database/free:latest

# Configure environment
cp .env.example .env
# Edit .env with your Telegram token, Oracle password, etc.

# Bootstrap database schema
ORACLE_SYSTEM_PASSWORD=YourPassword123 bun run db:schema

# Run
bun run dev
```

## Configuration

Create a `.env` file (Bun loads it automatically):

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from BotFather |
| `TELEGRAM_ALLOWED_USER_ID` | Yes | — | Your Telegram user ID |
| `ORACLE_PASSWORD` | Yes | — | Password for the `klaw` DB user |
| `ORACLE_USER` | No | `klaw` | Oracle schema owner |
| `ORACLE_CONNECTION_STRING` | No | `localhost:1521/FREEPDB1` | Oracle connection string |
| `BUDGET_WINDOW_HOURS` | No | `5` | Sliding window for token budget |
| `BUDGET_TOKEN_LIMIT` | No | `2000000` | Max tokens per window |
| `PRELOAD_TOKEN_BUDGET` | No | `2000` | Tokens for memory summaries |

### Voice (optional)

```bash
bun run setup:voice
```

This installs [whisper.cpp](https://github.com/ggerganov/whisper.cpp) for speech-to-text and [Piper](https://github.com/rhasspy/piper) for text-to-speech. Models are stored in `~/.klaw2/models/`.

| Variable | Default |
|----------|---------|
| `WHISPER_CLI_PATH` | `whisper-cli` |
| `WHISPER_MODEL_PATH` | `~/.klaw2/models/ggml-small.en.bin` |
| `PIPER_CLI_PATH` | `~/.klaw2/piper/piper` |
| `PIPER_VOICE_PATH` | `~/.klaw2/models/en_US-lessac-medium.onnx` |

## Commands

### Scripts

| Command | Description |
|---------|-------------|
| `bun run start` | Run the bot |
| `bun run dev` | Run with `--watch` (auto-reload) |
| `bun run db:schema` | Bootstrap Oracle schema |
| `bun run setup:voice` | Install whisper.cpp + Piper TTS |
| `bun test` | Run tests |

### Bot Commands

| Command | Description |
|---------|-------------|
| `/start` | Confirm the bot is online |
| `/new` | Clear the current Claude session |
| `/briefing [HH:MM\|off]` | Schedule or cancel a daily morning briefing |
| `/checkin [Nh\|off]` | Schedule or cancel periodic smart check-ins |

## Architecture

See [docs/architecture.md](docs/architecture.md) for the full architecture document with Mermaid diagrams covering:

- High-level system overview
- Message flow (text, voice, photos, documents)
- Model routing and budget degradation
- Memory system with progressive disclosure
- MCP server and tool catalog
- Task scheduler
- Database schema
- Design decisions and predecessor context

### Component Overview

```
src/
├── index.ts              Entry point
├── config.ts             Zod-validated environment config
├── telegram.ts           grammY bot + message handlers
├── agent.ts              Claude Code CLI wrapper
├── router.ts             Model selection + budget routing
├── memory.ts             Memory context + intent tag parsing
├── scheduler.ts          Task evaluation loop (60s)
├── voice.ts              Local STT (whisper.cpp) + TTS (Piper)
├── media.ts              Photo/document handling
├── mcp/
│   └── server.ts         MCP server (12 tools)
└── db/
    ├── connection.ts     Oracle pool
    ├── schema.sql        DDL
    ├── schema.ts         Schema bootstrap
    ├── conversations.ts  Message storage
    ├── memory.ts         Memory CRUD
    ├── tokens.ts         Token usage tracking
    └── tasks.ts          Task CRUD + scheduling
```

## Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| **Runtime** | Bun | Native TypeScript, `.env` auto-loading, fast spawn |
| **Telegram** | grammY | Event-driven middleware, official Bot API |
| **Database** | Oracle 26ai Free | Oracle Text search, VECTOR indexes, JSON columns |
| **Agent** | Claude Code CLI | Structured JSON output, MCP support, session resume |
| **Voice STT** | whisper.cpp | Local, private, no cloud dependency |
| **Voice TTS** | Piper | Local, fast, multiple voice models |
| **Validation** | Zod | Runtime type checking for config and IPC |

## License

Private project.
