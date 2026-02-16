# Dual-Agent Architecture: Assistant + Coding Agent

## Context

Klaw currently has a single container agent (custom Anthropic SDK tool loop) for all groups. The user wants a **coding agent** powered by Claude Code CLI for programming tasks, alongside the existing assistant agent for Telegram chat/scheduling. The existing assistant container doesn't start at runtime — fixing that is the first priority.

The coding agent accepts a relaxed security model: network access (Claude Code talks directly to `api.anthropic.com`), API key in container, bash/file tools enabled. The assistant agent keeps its hardened profile (`--network none`, proxy-based key isolation, IPC-only tools).

---

## Phase 1: Fix the Existing Assistant Container

**Goal:** Get the assistant container building and running end-to-end.

### 1.1 Debug container startup failure

The container uses `--read-only` filesystem + `npx tsx` entrypoint. Likely failure causes:
- `npx` writes to cache dirs that are read-only
- `--user` UID override conflicts with Dockerfile's `USER agent`
- tmpfs mounts may not cover all write paths tsx/node need

**Action:** Attempt `docker build` + `docker run` with the current setup, capture the error, and fix. Likely fix: switch entrypoint from `npx tsx` to `node --import tsx` or pre-compile to JS and use `node` directly.

### 1.2 Verify Dockerfile structure

- `container/Dockerfile` — review/fix entrypoint, user setup, directory permissions
- `container/build.sh` — no changes expected

### 1.3 End-to-end test

Manual test: `klaw start` → send Telegram message → verify proxy → container → IPC → response cycle.

**Files:** `container/Dockerfile`, `container/agent/package.json`, `container/build.sh`

---

## Phase 2: Dual-Agent Infrastructure

**Goal:** Allow groups to specify which container type (assistant vs code) to use.

### 2.1 Schema changes

Add fields to `GroupSchema` in `src/config/schema.ts`:

```typescript
const GroupSchema = z.object({
  name: z.string(),
  folder: z.string(),
  type: z.enum(['assistant', 'code']).default('assistant'),
  image: z.string().optional(),   // override global container.image
  trigger: z.string().optional(),
  mounts: z.array(MountSchema).optional(),
  timeout: z.number().optional(),
  chatId: z.number().optional(),  // map a Telegram chat to this group
})
```

Add a code container image default to `ContainerSchema`:

```typescript
const ContainerSchema = z.object({
  image: z.string().default('klaw-agent:latest'),
  codeImage: z.string().default('klaw-code:latest'),
  // ... rest unchanged
})
```

### 2.2 Container spawn — group-aware image + security profile

Modify `buildDockerArgs()` in `src/agent/container.ts`:

- **Image selection:** `groupConfig?.image ?? (isCodeGroup ? config.container.codeImage : config.container.image)`
- **Security profile for code groups:**
  - Remove `--network none` (needs internet for Claude Code → Anthropic API)
  - Pass `ANTHROPIC_API_KEY` directly (no proxy)
  - Increase resource limits: `--memory=2g`, `--cpus=2.0`
  - Keep `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--read-only`, `--pids-limit`
  - Add `--cap-add=NET_RAW` only if needed for DNS (test without first)
  - Mount project directory from group's `mounts` config

### 2.3 Wire up group-to-chat mapping

Fix `resolveGroup()` in `src/agent/router.ts` — currently stubbed. Check `chatId` field on group configs to map Telegram chats to named groups.

### 2.4 Config example

```json5
{
  groups: {
    coding: {
      name: "Coding",
      folder: "coding",
      type: "code",
      chatId: 123456789,  // specific Telegram chat
      mounts: [
        { hostPath: "/home/kwill/workspace", containerPath: "/workspace", readOnly: false }
      ],
      timeout: 600000,  // 10 min for coding tasks
    },
  },
}
```

**Files:** `src/config/schema.ts`, `src/agent/container.ts`, `src/agent/router.ts`

---

## Phase 3: Code Agent Container

**Goal:** Build a Docker image that runs Claude Code CLI in headless mode.

### 3.1 Container image (`container/code/`)

New directory alongside existing `container/agent/`:

- `container/code/Dockerfile` — based on `node:22`, installs `@anthropic-ai/claude-code` globally
- `container/code/entrypoint.sh` — wraps `claude -p "$KLAW_PROMPT" --output-format json` with env setup
- `container/code/build.sh` — builds `klaw-code:latest`

Claude Code headless invocation:
```bash
claude -p "$KLAW_PROMPT" \
  --output-format json \
  --model "$KLAW_MODEL" \
  --allowedTools "Edit,Read,Write,Bash,Glob,Grep" \
  --max-turns 50
```

The `--dangerously-skip-permissions` flag or a pre-configured permissions profile will be needed for non-interactive use.

### 3.2 Output parsing

Claude Code `--output-format json` returns structured JSON. Add a `parseCodeAgentOutput()` function in `container.ts` that extracts the response text from the JSON output (falls back to sentinel parsing for assistant containers).

### 3.3 IPC bridge for Klaw tools

Claude Code supports MCP servers. Create a lightweight MCP server that exposes Klaw's IPC tools (send_message, schedule_task, etc.) to Claude Code:

- `container/code/mcp-klaw/` — MCP server that writes IPC files (same format as current agent)
- Configured via Claude Code's MCP settings or `--mcp-server` flag
- This lets the coding agent send Telegram messages and schedule tasks while coding

### 3.4 CLAUDE.md for coding groups

The coding group's CLAUDE.md provides project-specific instructions (like a normal Claude Code project). Mounted at `/workspace/CLAUDE.md` or via Claude Code's native discovery.

**Files:** `container/code/Dockerfile`, `container/code/entrypoint.sh`, `container/code/build.sh`, `container/code/mcp-klaw/`

---

## Phase 4: Classifier Enhancement

**Goal:** Detect coding intent and route to the code agent when appropriate.

### 4.1 Coding intent detection

Add to `src/agent/classifier.ts`:
- New keyword set for coding: "fix bug", "implement", "refactor", "write code", "PR", "commit", etc.
- When coding intent detected AND a code group exists, return metadata indicating code routing
- User override: `!code` prefix forces code agent (similar to `!opus`)

### 4.2 Router integration

Modify `routeToAgent()` in `src/agent/router.ts`:
- If classifier returns coding intent, find a group with `type: 'code'`
- If no code group configured, fall back to assistant (graceful degradation)
- Model defaults: Opus for code groups, Sonnet for simple code changes

**Files:** `src/agent/classifier.ts`, `src/agent/router.ts`

---

## Implementation Order

1. **Phase 1** — Fix assistant container (do this first, block everything else)
2. **Phase 2.1-2.2** — Schema + container.ts changes (infrastructure)
3. **Phase 3.1-3.2** — Code agent container image + output parsing
4. **Phase 2.3** — Group-to-chat mapping
5. **Phase 3.3** — MCP bridge for Klaw tools in code agent
6. **Phase 4** — Classifier enhancement (can be done last, manual `!code` override works in the meantime)

## Verification

1. **Assistant container:** `./container/build.sh` succeeds, manual `docker run` with test env vars produces sentinel output
2. **Code container:** `./container/code/build.sh` succeeds, manual `docker run` with `ANTHROPIC_API_KEY` + `KLAW_PROMPT="say hello"` returns JSON
3. **Integration:** `klaw start` → send message to assistant group → get response; send message to coding group → get code agent response
4. **Classifier:** Send "fix the bug in auth.ts" → routes to code agent; send "what's the weather" → routes to assistant
