# Memory System

Klaw stores and retrieves long-term memories using Oracle 26ai. Memories persist across sessions and are automatically surfaced when relevant to your messages.

## How It Works

```
You send a message
  -> Klaw searches existing memories for relevant context (keyword search)
  -> Matching memory summaries are injected into the system prompt
  -> Claude processes your message with memory context
  -> Claude can call MCP tools to store/recall/forget memories
  -> Intent tags in Claude's response ([REMEMBER:], [GOAL:], [DONE:]) are parsed and processed
  -> Tags are stripped before the response is sent to you
```

## Memory Types

| Type | What It Stores | When To Use |
|---|---|---|
| **episodic** | Events, interactions, things that happened | Meetings, conversations, experiences |
| **semantic** | Facts, preferences, knowledge, goals | Likes/dislikes, personal info, goals with deadlines |
| **procedural** | Workflows, how-to, action patterns | Deployment steps, routines, recurring processes |
| **entity** | People, projects, systems | Names, roles, relationships, project details |

## Cheat Sheet

### Storing Memories

Klaw stores memories two ways: explicitly via MCP tools (Claude decides to call `store_memory`), or implicitly when you ask it to remember something.

| What you send | What happens | Memory type |
|---|---|---|
| `Remember that my favorite language is Rust` | Stores as a semantic fact | semantic |
| `I had a meeting with Sarah today about the Q3 roadmap` | Stores as an event | episodic |
| `My deploy process is: run tests, build, push to registry, update k8s` | Stores as a workflow | procedural |
| `Eric Larson is my manager, he works in the Portland office` | Stores as a person entity | entity |
| `Set a goal: finish the API migration by March 15th` | Stores as a semantic memory with deadline metadata | semantic (goal) |

### Retrieving Memories

Memories are retrieved automatically and via explicit requests.

**Automatic (progressive disclosure):** Before every message, Klaw runs a keyword search against your message and injects matching memory summaries into Claude's system prompt. Claude can then hydrate full content for specific memories it needs using `recall_memory`.

**Explicit requests:**

| What you send | What happens |
|---|---|
| `What do you know about my programming preferences?` | Claude searches memories and returns relevant facts |
| `What meetings do I have coming up?` | Claude recalls episodic memories about meetings |
| `What are my current goals?` | Claude calls `list_goals` to show active goals with deadlines |
| `Tell me about Eric Larson` | Claude recalls entity memories about Eric |

### Updating & Forgetting

| What you send | What happens |
|---|---|
| `Actually, my favorite language is Go now, not Rust` | Claude forgets the old memory and stores the updated one |
| `Forget that I like hiking` | Claude calls `forget_memory` to supersede it |
| `I finished the API migration, mark that goal as done` | Claude calls `complete_goal` to supersede the goal |

### Goals

Goals are semantic memories with a `deadline` in their metadata. They have their own lifecycle:

| What you send | What happens |
|---|---|
| `Set a goal: read 2 books this month, deadline Feb 28` | Creates a goal with deadline |
| `List my goals` | Shows all active goals ordered by deadline |
| `Mark the reading goal as done` | Supersedes the goal (soft delete) |

## Intent Tags

Claude can embed intent tags in its responses to trigger memory operations. These are stripped before the message reaches you.

| Tag | Effect |
|---|---|
| `[REMEMBER: user prefers dark mode]` | Stores a semantic memory |
| `[GOAL: finish report \| deadline: 2026-03-01]` | Stores a goal with deadline |
| `[DONE: <32-char hex ID>]` | Completes/supersedes a goal by ID |

You won't see these tags in the bot's responses -- they're parsed and removed automatically.

## Search

Currently uses Oracle Text keyword search (`CONTAINS()` / `SCORE()`). Queries are matched against memory content, and results are ranked by relevance score with a fallback to most-recent ordering.

Superseded memories (soft-deleted or replaced) are excluded from all search results.

## Terminal Logs

When running `bun run start`, you'll see memory activity in the terminal:

```
Routing: tier=haiku model=claude-haiku-4-5-20251001 budget=0.2%
[memory] Context injected into system prompt:
## Relevant Memories
- [semantic] 4AD871B21AF55DB6E063020011AC9E50: User's favorite color is green
[mcp] store_memory: type=semantic content="User prefers TypeScript over JavaScript"
[mcp] recall_memory: query="programming preferences" type=all ids=none
[mcp] recall_memory: 3 results
[intent] Tags found: { remembers: ["user likes hiking"], goals: [], completions: [] }
```

## Database

Memories are stored in the `memory` table in Oracle 26ai:

| Column | Purpose |
|---|---|
| `id` | RAW(16) primary key (SYS_GUID) |
| `type` | episodic / semantic / procedural / entity |
| `content` | CLOB -- the memory text |
| `confidence` | 0.00-1.00, defaults to 1.0 (reserved for future decay) |
| `access_count` | Bumped each time the memory is recalled by ID |
| `superseded_by` | Points to replacement memory (soft delete) |
| `metadata` | JSON -- type-specific data (deadline, entity_type, steps, etc.) |
| `embedding` | VECTOR(1536, FLOAT32) -- reserved for future vector search |
