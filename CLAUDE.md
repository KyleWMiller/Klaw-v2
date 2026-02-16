# Klaw v2

Personal AI assistant — Telegram bot backed by Claude Code CLI, Oracle 26ai, and Bun.

## Commands

- `bun run start` — run the bot
- `bun run dev` — run with --watch
- `bun run db:schema` — bootstrap Oracle schema (needs ORACLE_SYSTEM_PASSWORD)
- `bun run setup:voice` — install whisper.cpp (STT) + Piper TTS
- `bun test` — run tests

## Stack

- **Runtime:** Bun (auto-loads .env, native TypeScript)
- **Telegram:** grammY
- **Database:** Oracle 26ai Free (Docker, oracledb Thin mode)
- **Agent:** Claude Code CLI (`claude -p`)
- **Voice:** whisper.cpp (STT) + Piper TTS (local)
- **Config:** Zod validation in src/config.ts

## Bot Commands

- `/start` — confirm bot is online
- `/new` — clear Claude session
- `/briefing [HH:MM|off]` — schedule/cancel daily morning briefing
- `/checkin [Nh|off]` — schedule/cancel periodic smart check-in

## Conventions

- Use Bun APIs over Node.js equivalents (Bun.file, Bun.$, etc.)
- Use `bun add` not `npm install`
- All source in `src/`, entry point is `src/index.ts`
- Oracle connection via pool in `src/db/connection.ts`
- Single-user auth: only TELEGRAM_ALLOWED_USER_ID can interact with the bot

## Database

- Docker: `docker run -d --name oracle-ai-db -p 1521:1521 -e ORACLE_PWD=... -v oracle-ai-data:/opt/oracle/oradata container-registry.oracle.com/database/free:latest`
- Schema owner: `klaw` user in `FREEPDB1`
- DDL reference: `src/db/schema.sql`
- Bootstrap runner: `src/db/schema.ts`
