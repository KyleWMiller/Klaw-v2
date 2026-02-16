# Memory Taxonomy Implementation Strategy for Klaw

> **Status**: Post-MVP feature
> **Priority**: High — first post-MVP enhancement
> **Dependencies**: sqlite-vec, @xenova/transformers

## Context

Klaw's DESIGN.md already specifies SQLite (better-sqlite3) for storage and mentions sqlite-vec as a post-MVP consideration. This document defines how to add a cognitive-science-inspired memory taxonomy — episodic, semantic, procedural, entity — to give the agent persistent cross-session memory while staying true to Klaw's "simple codebase, real capability" principles.

Research covered: Mem0, Letta/MemGPT, LangGraph, Zep, Motorhead, and Hindsight (OpenClaw's memory system). The most relevant patterns came from Hindsight (SQLite-based, markdown-canonical, multi-strategy retrieval) and Letta (tiered memory with episodic-to-semantic consolidation).

---

## Why Memory Taxonomy Matters

LLMs have fixed context windows. Even with 128K-200K tokens, you can't fit "everything the agent has ever learned about you." The naive fix — stuff everything into the prompt — doesn't scale.

The insight from cognitive science: not all memories are the same kind of thing. Treating them uniformly (as a flat vector store) loses important structure. A taxonomy lets the system store, retrieve, and age different memory types appropriately.

| Memory Type | Human Analogy | What It Stores | Example |
|---|---|---|---|
| **Episodic** | "I remember that conversation" | Past interactions, events | "Last Tuesday you asked me to refactor the auth module" |
| **Semantic** | "I know that X is true" | Facts, knowledge, preferences | "User prefers Rust over Go" |
| **Procedural** | "I know how to do X" | Workflows, action patterns | "When deploying, run tests first, then build, then push" |
| **Entity** | "I know who/what X is" | People, projects, systems | "John is user's boss at Acme Corp" |

---

## Architecture

### Storage

Single database at `~/.klaw/memory.db` (separate from the message DB). Uses:
- **SQLite tables** for structured memory records + metadata
- **FTS5 virtual table** for keyword/BM25 search
- **sqlite-vec virtual table** for vector similarity search (384-dim embeddings)

### Scope Model

| Memory Type | Default Scope | Rationale |
|-------------|---------------|-----------|
| **Episodic** | group | "What we discussed in this chat" is contextual |
| **Semantic** | global | "User prefers Rust" applies everywhere |
| **Procedural** | global | "How to deploy" applies everywhere |
| **Entity** | global | "John is my boss" applies everywhere |

When the agent recalls memories, it sees: all global memories + group-scoped memories for the current group.

#### How the Agent Interacts with Memory

The agent runs in a container and can't access SQLite directly. Two mechanisms:

1. **Pre-loaded context with progressive disclosure** (before agent spawns): Host takes the incoming message, runs hybrid search against the memory DB, and writes results to `preloaded_memories.json` mounted into the container. Results are **summaries only** — id, type, one-line content preview, relevance score. The agent scans these at startup (zero latency), then requests full details for the ones it needs via `recall_memory`. This keeps pre-load token cost low while giving the agent access to a wider set of potentially relevant memories.

2. **MCP tools** (during agent run): `store_memory` (fire-and-forget IPC, same pattern as `send_message`), `recall_memory` (synchronous IPC — agent writes request, polls for response file, host responds within 1-2s via the existing 1s IPC watcher), `forget_memory` (fire-and-forget).

### Token Budgeting

Memory pre-loading and recall are governed by a **token budget** rather than a fixed count. This handles variable memory sizes — a procedural memory with 8 steps consumes more tokens than a semantic memory like "prefers dark mode."

Token estimation uses `chars / 4` — no external tokenizer dependency, instant execution, works offline. The ~20% error margin is managed by budgeting conservatively (target 80% of the actual token limit). See [research/token-counting.md](token-counting.md) for the full analysis of tokenizer options.

Config uses `preloadTokenBudget` instead of a fixed count:

```json5
memory: {
  preloadTokenBudget: 2000,  // Token budget for pre-loaded memory summaries
  recallTokenBudget: 4000,   // Token budget for full memory hydration per recall
}
```

### Embedding Approach

**Local-first**: Transformers.js with `Xenova/all-MiniLM-L6-v2` (384 dimensions, ~30MB model cached to `~/.klaw/models/`). No API costs, no network dependency, works offline. Configurable fallback to Voyage AI API if local model fails.

---

## Schema

```sql
CREATE TABLE memories (
  id TEXT PRIMARY KEY,                     -- UUID
  type TEXT NOT NULL,                      -- 'episodic' | 'semantic' | 'procedural' | 'entity'
  content TEXT NOT NULL,                   -- Natural language memory content
  source_group TEXT,                       -- Group folder where memory originated
  scope TEXT NOT NULL DEFAULT 'global',    -- 'global' | 'group'
  confidence REAL NOT NULL DEFAULT 1.0,    -- 0.0-1.0, decays or boosts over time
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  superseded_by TEXT,                      -- ID of memory that replaces this one
  metadata TEXT                            -- JSON for type-specific data
);

-- FTS5 for keyword/BM25 search
CREATE VIRTUAL TABLE memories_fts USING fts5(content, id UNINDEXED, type UNINDEXED);

-- sqlite-vec for vector similarity search
CREATE VIRTUAL TABLE memories_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[384]);

-- Entity relationships (lightweight graph)
CREATE TABLE entity_relations (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES memories(id),
  predicate TEXT NOT NULL,                 -- e.g. 'works_at', 'manages', 'part_of'
  object_id TEXT NOT NULL REFERENCES memories(id),
  created_at TEXT NOT NULL
);

-- Audit trail
CREATE TABLE memory_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL,                 -- 'create' | 'update' | 'supersede' | 'decay'
  memory_id TEXT NOT NULL,
  details TEXT,                            -- JSON
  created_at TEXT NOT NULL
);
```

### Type-Specific Metadata Examples

**Episodic**: `{ "event_date": "2026-02-05", "chat_id": "telegram:-100123", "message_ids": ["msg_1"] }`
**Semantic**: `{ "category": "preference", "subject": "language" }`
**Procedural**: `{ "trigger": "deployment", "steps": ["test", "build", "deploy"] }`
**Entity**: `{ "entity_type": "person", "name": "John Smith", "aliases": ["John"], "properties": { "role": "boss" } }`

---

## MCP Tools

### `store_memory`
- Params: `content` (string), `type` (enum), `scope` (optional, defaults by type), `metadata` (optional JSON), `supersedes` (optional memory ID)
- Mechanism: Fire-and-forget IPC file write
- Agent prompt guidance tells it when to store (preferences, entities, workflows, significant events)

### `recall_memory`
- Params: `query` (string), `type` (optional filter), `ids` (optional, for hydrating specific pre-loaded summaries), `max_results` (default 5)
- Mechanism: Synchronous IPC — writes request, polls for response at 200ms intervals, 10s timeout
- Host runs hybrid search (vector + FTS, merged with Reciprocal Rank Fusion)
- When `ids` provided, skips search and returns full content for those memories (hydration step of progressive disclosure)

### `forget_memory`
- Params: `memory_id`, `reason` (optional)
- Mechanism: Fire-and-forget IPC, sets `superseded_by` or deletes

---

## Retrieval: Hybrid Search with RRF

Every search (both pre-load and on-demand recall) runs two strategies in parallel:

1. **Vector similarity** — embed query with Transformers.js, search `memories_vec` for nearest neighbors
2. **BM25 keyword** — search `memories_fts` with the raw query text

Results merged with **Reciprocal Rank Fusion**: `score(d) = sum(1/(60 + rank))` across both lists. This is simple, proven, and avoids the need to normalize different score scales.

Post-merge filters: exclude superseded memories, apply scope rules (global + current group), apply optional type filter. Return top N.

---

## Write Strategy

**Primary: Agent-decided.** The agent calls `store_memory` when it identifies something worth remembering. System prompt / CLAUDE.md instructs the agent:
- Preferences stated by user → semantic
- People/projects/systems mentioned → entity
- Multi-step workflows learned or executed → procedural
- Significant events or decisions → episodic

**Deduplication gate:** Before storing, check if an existing memory of the same type has cosine similarity > 0.92. If so, update the existing memory's `updated_at` and boost confidence instead of creating a duplicate.

**Session self-summary:** The agent's CLAUDE.md instructs it to store an episodic memory summarizing each significant session before exiting. This costs no extra API calls — it's part of the agent's existing turn. No separate LLM call needed.

---

## Compaction Strategy

1. **Weekly job** via task scheduler: episodic memories older than 30 days, grouped by week, with 5+ memories per group → summarize into a single episodic memory, mark originals as superseded
2. **Episodic-to-semantic promotion**: if the same fact appears in 3+ episodic memories, auto-create a semantic memory
3. **Confidence decay**: memories never accessed gradually lose confidence; very low confidence memories (< 0.1) are cleanup candidates

---

## Config Addition

```json5
// Added to KlawConfig schema
memory: {
  enabled: true,
  embedding: {
    provider: "local",           // "local" | "voyage" | "openai"
    model: "Xenova/all-MiniLM-L6-v2",
    cacheDir: "~/.klaw/models"
  },
  preloadTokenBudget: 2000,      // Token budget for pre-loaded memory summaries
  recallTokenBudget: 4000,       // Token budget for full memory hydration per recall
  compaction: {
    enabled: false,
    intervalDays: 7,
    episodicAgeDays: 30
  }
}
```

---

## New Files

```
src/memory/
  types.ts           -- Memory interfaces, MemoryType enum
  schema.ts          -- SQL schema creation
  index.ts           -- DB init, sqlite-vec loading
  store.ts           -- Create/update/supersede/delete operations + dedup check
  search.ts          -- Hybrid vector+FTS search with RRF merge
  embeddings.ts      -- Transformers.js pipeline wrapper, embed() function
  preload.ts         -- Pre-spawn memory retrieval, writes preloaded_memories.json
```

## Modified Files

```
src/config/schema.ts       -- Add memory config section to Zod schema
src/ipc/watcher.ts         -- Handle store_memory, recall_memory, forget_memory IPC types
src/agent/container.ts     -- Write preloaded_memories.json before spawn, mount memory IPC dirs
container/agent/src/mcp.ts -- Add store_memory, recall_memory, forget_memory tools
```

## New Dependencies

```json
{
  "sqlite-vec": "^0.1.0",
  "@xenova/transformers": "^2.17.0"
}
```

---

## Build Order

| Phase | What | Files |
|-------|------|-------|
| 1 | Types, schema, DB init | `memory/types.ts`, `memory/schema.ts`, `memory/index.ts` |
| 2 | Embedding pipeline | `memory/embeddings.ts` |
| 3 | Store operations + dedup | `memory/store.ts` |
| 4 | Hybrid search | `memory/search.ts` |
| 5 | MCP tools + IPC handlers | `container/agent/src/mcp.ts`, `src/ipc/watcher.ts` |
| 6 | Pre-load + context injection | `memory/preload.ts`, `src/agent/container.ts` |
| 7 | Config integration | `src/config/schema.ts` |
| 8 | Compaction | `memory/compaction.ts` |
| 9 | CLI commands | `klaw memory search`, `klaw memory stats` |

---

## Research Sources

### Frameworks Analyzed

| Framework | Key Pattern Borrowed | Why Relevant |
|-----------|---------------------|--------------|
| **Hindsight** (OpenClaw) | SQLite + FTS5 + embeddings, 4-network taxonomy (World/Experience/Opinion/Observation), RETAIN/RECALL/REFLECT operations | Closest to Klaw's architecture — SQLite-based, markdown-canonical |
| **Letta/MemGPT** | Core/Recall/Archival tiers, episodic→semantic consolidation, recursive summarization | Best compaction model — progressive summarization with strategic forgetting |
| **Mem0** | Three-tier hybrid (KV + graph + vector), priority scoring, memory bloat prevention | Practical deduplication and decay patterns |
| **LangGraph** | Thread-scoped vs cross-thread memory, pre-model injection hooks, agent memory tools | Clean separation of short-term vs long-term, good retrieval injection points |
| **Zep/Graphiti** | Temporal knowledge graph, entity-relationship triplets, sub-200ms retrieval | Entity relations model (adapted as lightweight `entity_relations` table) |
| **Motorhead** | Window-based incremental summarization, background processing | Influenced the compaction strategy (automatic, non-blocking) |

### sqlite-vec

- Pure C SQLite extension, no external deps, loads via `sqliteVec.load(db)` with better-sqlite3
- Brute-force vector search (practical up to ~1M vectors)
- Supports L2, cosine, L1, hamming distance with SIMD acceleration
- `vec0` virtual table, `FLOAT[384]` column type, `MATCH` operator for KNN queries
- npm package: `sqlite-vec`

### Embedding Options for Node.js

| Option | Dims | Size | Latency | Cost |
|--------|------|------|---------|------|
| **Transformers.js** (Xenova/all-MiniLM-L6-v2) | 384 | ~30MB | Local, fast | Free |
| **Voyage AI** (voyage-3.5) | 1024 | API | Network | Per-request |
| **OpenAI** (text-embedding-3-small) | 1536 | API | Network | Per-request |
