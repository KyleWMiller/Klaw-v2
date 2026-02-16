# Add `read_file` and `list_directory` tools to container agent

## Context

The **assistant** container agent can send messages, manage tasks, and read logs — but has no way to read files or browse directories in user-configured mounts. Files mounted at e.g. `/workspace` are physically present in the container but invisible to the agent because there are no tools to access them.

**Code agents are unaffected** — they run Claude Code, which already has built-in `Read`, `Glob`, `Grep`, `Write`, `Edit` tools. The custom tool loop in `mcp.ts` is only used by assistant agents.

These are **local filesystem operations** — no IPC or host-side changes needed. The Docker container is already the security boundary (mount allowlisting, blockedPatterns, `--network none`, `--cap-drop=ALL`).

## Changes

### 1. `container/agent/src/mcp.ts` — add tools + helpers

**New imports:** `readFileSync`, `readdirSync`, `lstatSync`, `join`

**New constants:**
- `MAX_READ_BYTES = 100 * 1024` — cap output per read (~25K tokens)
- `MAX_DIR_ENTRIES = 500`
- `BLOCKED_PATHS = ['/agent/ipc', '/agent/proxy']` — hide internal infrastructure

**New helpers:**
- `isPathBlocked(path)` — resolve path, check against BLOCKED_PATHS
- `isBinaryFile(buffer)` — check first 8KB for null bytes

**`read_file` tool:**
- Params: `path` (required), `offset` (1-based line number), `limit` (max lines)
- Handler: `readFileSync` → binary check → line slicing → line-numbered output → size cap
- Returns: `{ success, path, content, totalLines, fromLine, toLine, truncated }`
- Errors: ENOENT, EACCES, EISDIR, binary detected, blocked path

**`list_directory` tool:**
- Params: `path` (required)
- Handler: `readdirSync` → sort → `lstatSync` each entry → cap at 500
- Returns: `{ success, path, entries: [{name, type, size}], total, truncated }`
- Errors: ENOENT, EACCES, ENOTDIR, blocked path

Both tools return data synchronously (no IPC write) — the result goes straight back to the model as a tool result.

### 2. `container/agent/src/agent.ts` — system prompt tweak (optional)

Line 83: expand the tools hint to mention file operations:
```
'- Use tools when the user asks to schedule tasks, read logs, read files, browse directories, etc.'
```

### 3. Rebuild container

Run `./container/build.sh` after changes.

## Verification

1. `npm run typecheck` in `container/agent/` (or just build the container)
2. `./container/build.sh` — confirm image builds
3. Send a message to the agent asking it to list a mounted directory and read a file
4. Verify blocked paths: agent should get "Access denied" for `/agent/ipc`
5. Verify binary detection: agent should refuse to read a binary file
6. Verify large file truncation: agent should report `truncated: true` and suggest offset/limit
