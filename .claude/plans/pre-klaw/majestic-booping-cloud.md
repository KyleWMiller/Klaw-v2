# Plan: Create `docs/architecture.md`

## Context

Architecture information is scattered across `research/DESIGN.md` (747 lines of design rationale + architecture), `research/architecture-flow.md` (396 lines of diagrams), and `CLAUDE.md` (compact summary). None of these serve as a clean, current architecture reference. Key subsystems like the API proxy, skills system, and container security hardening are undocumented or barely mentioned.

Goal: create a single `docs/architecture.md` that is an accurate, scannable reference for how Klaw works today.

## Approach

Create one new file: `docs/architecture.md`. Content is sourced from actual code (primary) and adapted from existing research docs where accurate. Design rationale and NanoClaw/OpenClaw comparisons stay in `research/`. Config reference and CLI commands stay in `docs/getting-started.md`.

## Outline (~400 lines)

### 1. Overview (~15 lines)
- What Klaw is, corrected stats (38 source files, two npm projects)
- 5 design principles distilled from DESIGN.md (no comparison language)

### 2. System Architecture (~35 lines)
- Two-process model: host + ephemeral container
- **Mermaid diagram**: system topology (host subsystems, proxy, container, IPC, SQLite)
- Adapted from architecture-flow.md sec 1, updated to include proxy

### 3. Data Flow (~55 lines)
- End-to-end message lifecycle (Telegram in -> response out)
- **Mermaid sequence diagram**: full flow including proxy
- Three entry points mentioned: Telegram, scheduler, CLI (focus on Telegram)

### 4. Host Process (~220 lines, 10 subsections)

| Subsection | Source files | Key content |
|---|---|---|
| 4.1 Channel Layer | `channels/types.ts`, `manager.ts`, `telegram.ts` | Channel interface, Telegram adapter |
| 4.2 Message Router | `agent/router.ts` | Orchestration: group resolution, trigger logic, active agent guard |
| 4.3 Model Classifier | `agent/classifier.ts` | Two-tier classification + **mermaid flowchart** |
| 4.4 Budget System | `agent/budget.ts` | 5-hour window, opus-equivalent conversion, degradation table |
| 4.5 Session Monitor | `agent/session-monitor.ts` | Context depth tracking, independent from budget |
| 4.6 API Proxy | `agent/proxy.ts` | **NEW** - credential isolation, token counting, session limits, budget headers, **mermaid sequence diagram** |
| 4.7 IPC Watcher | `ipc/watcher.ts` | Polling, validation pipeline, authorization matrix table |
| 4.8 Scheduler | `scheduler/index.ts` | Cron/interval/once, validation limits |
| 4.9 Database | `db/index.ts` | Schema (5 tables), WAL mode |
| 4.10 Health Monitor | `health/monitor.ts` | Alert-once-per-incident pattern |

### 5. Container Agent (~80 lines)
- Entry point and env vars
- Tool-use loop (agent.ts): proxy routing, CLAUDE.md loading, budget warning handling
- MCP tools table (mcp.ts): 8 tools with descriptions
- Dockerfile summary

### 6. Container Security Model (~90 lines, biggest gap to fill)
- Network isolation (`--network none`)
- Credential isolation (env allowlist, proxy injection)
- Resource limits table (memory, CPU, pids, nofile)
- Filesystem hardening (cap-drop, no-new-privileges, read-only root, tmpfs)
- Mount security (allowlist, blocked patterns, symlink prevention, SELinux)
- IPC security (Zod validation, size limits, group scoping, rate limits)

### 7. Skills System (~30 lines)
- Path convention, generated from templates on `klaw start`
- Three built-in skills: /setup, /customize, /debug
- Bootstrap skill for onboarding

### 8. Onboarding (~30 lines)
- First-run detection, bootstrap skill, `complete_onboarding` IPC
- Two-tier profile: compact CLAUDE.md block + full profile.json

### 9. Source File Reference (~55 lines)
- Complete table: 35 host files + 3 container files
- Columns: path, module, purpose

### 10. Runtime File Structure (~30 lines)
- `~/.klaw/` directory tree with annotations
- Include proxy socket dir and skills dir (missing from existing docs)

## Mermaid Diagrams (5)

1. System topology (sec 2) - `graph TB`
2. End-to-end message flow (sec 3) - `sequenceDiagram`
3. Classification pipeline (sec 4.3) - `flowchart TD`
4. Proxy interaction (sec 4.6) - `sequenceDiagram` **new, doesn't exist anywhere**
5. Volume mount topology (sec 5) - `graph LR`

## Key Source Files to Read

- `src/agent/proxy.ts` - biggest doc gap, must read fully
- `src/agent/container.ts` - security hardening details
- `src/agent/router.ts` - orchestration flow
- `src/ipc/watcher.ts` - IPC validation + authorization
- `src/agent/session-monitor.ts` - barely documented
- `src/skills/templates.ts` + `src/skills/writer.ts` - undocumented
- `src/db/index.ts` - schema
- `src/health/monitor.ts` - alert pattern
- `research/architecture-flow.md` - reusable diagrams
- `container/agent/src/mcp.ts` - tool definitions

## What's excluded (and where it lives)

- Design rationale, NanoClaw/OpenClaw comparisons -> `research/DESIGN.md`
- Config reference, CLI commands, env vars -> `docs/getting-started.md`
- Post-MVP features (memory system, WhatsApp/Discord, inline keyboards)
- Installation/setup instructions -> `docs/getting-started.md`

## Verification

- Cross-check all file paths against actual source tree
- Verify threshold values match `src/config/schema.ts` defaults
- Confirm mermaid diagrams render (valid syntax)
- Ensure no duplication with `docs/getting-started.md`
