# Klaw Security Review

**Date**: 2026-02-06
**Scope**: Full codebase audit + modern AI sandboxing research
**Verdict**: **Do not run on a personal system without hardening.** Sandboxing on a dedicated machine or VM is strongly recommended until Tier 1 fixes are applied.

---

## TL;DR

Klaw's architecture is fundamentally sound — container isolation, IPC authorization gates, parameterized SQL — but **multiple gaps exist that are critical for a personal machine**. The project currently satisfies all three conditions of the **"Lethal Trifecta"** (private data access + untrusted input + exfiltration vector), meaning a successful prompt injection could lead to credential theft or data exfiltration from your personal system.

**Top 5 actions before running on a personal machine:**

1. Add Docker resource limits and `--cap-drop=ALL` to container launches
2. Require an explicit mount allowlist (block default-allow behavior)
3. Enforce network egress filtering (agent should only reach Anthropic API)
4. Validate all IPC messages with Zod schemas
5. Make empty `allowedUsers` fatal, not a warning

---

## Table of Contents

1. [Should It Be Sandboxed?](#1-should-it-be-sandboxed)
2. [The Lethal Trifecta Problem](#2-the-lethal-trifecta-problem)
3. [Critical Findings by Area](#3-critical-findings-by-area)
4. [Modern AI Sandboxing Research](#4-modern-ai-sandboxing-research)
5. [Prompt Injection Defense Patterns](#5-prompt-injection-defense-patterns)
6. [Prioritized Recommendations](#6-prioritized-recommendations)
7. [Hardened Docker Run Template](#7-hardened-docker-run-template)
8. [Sources](#8-sources)

---

## 1. Should It Be Sandboxed?

**Yes.** Running Klaw on a personal system without hardening is risky because:

- **Container agents mount host directories** — a compromised agent can read/write to those paths
- **No resource limits** — a rogue agent can exhaust CPU/memory/disk
- **No network egress filtering** — agents can make arbitrary outbound connections
- **Telegram is a public-facing attack surface** — anyone who discovers the bot can send prompt injection payloads
- **Secrets are stored in plaintext** — config files, database, and IPC files are unencrypted

### Isolation Options (ranked)

| Approach | Isolation Level | Effort | Recommendation |
|---|---|---|---|
| **Current** (Docker, no hardening) | Namespace only | None | Not sufficient for personal machine |
| **Hardened Docker** (this doc's recommendations) | Namespace + seccomp + caps + limits | Medium | **Minimum viable** for personal use |
| **gVisor runtime** (`runsc`) | User-space kernel interception | Low (drop-in) | Good balance of security/effort |
| **Dedicated VM** (Firecracker/Kata) | Hardware-level isolation | High | Best for high-security use |
| **Dedicated machine** | Physical isolation | Highest | Overkill unless handling sensitive data |

**Recommendation**: Apply the hardened Docker configuration (Section 7) as an immediate fix. If you handle sensitive credentials on this machine (SSH keys, cloud creds, GPG), run Klaw inside a dedicated VM or consider gVisor as a Docker runtime.

---

## 2. The Lethal Trifecta Problem

Coined by Simon Willison (2025), the "Lethal Trifecta" describes three conditions that together make an AI system critically vulnerable:

1. **Access to private data** — Klaw agents can mount host directories containing files, SSH keys, credentials
2. **Exposure to untrusted input** — Telegram messages from users (even allowlisted users can be socially engineered)
3. **Exfiltration vector** — Agents have unrestricted network access; can also exfiltrate via IPC `send_message`

**If all three are present, a prompt injection can read private data and send it externally.**

### How to break the trifecta in Klaw

Pick at least one leg to eliminate:

- **Remove private data access**: Never mount directories containing credentials. Use an explicit allowlist of safe directories.
- **Remove exfiltration vector**: Network-isolate containers to only reach the Anthropic API. Rate-limit and size-limit `send_message`.
- **Reduce untrusted input impact**: Use structured message formats (not string concatenation) when integrating Claude SDK.

---

## 3. Critical Findings by Area

### 3.1 Container Security

**File**: `src/agent/container.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| No `--memory`, `--cpus`, `--pids-limit` flags | **CRITICAL** | 43-93 |
| No `--cap-drop=ALL` | **CRITICAL** | 43-93 |
| No `--security-opt=no-new-privileges` | HIGH | 43-93 |
| No `--read-only` root filesystem | HIGH | 43-93 |
| No custom seccomp profile | MEDIUM | 43-93 |
| Environment variables (`KLAW_PROMPT`, etc.) not sanitized for shell metacharacters | **CRITICAL** | 54-66 |
| No `--network` isolation flag | **CRITICAL** | 43-93 |

**Environment variable injection example** (line 58):
```typescript
'-e', `KLAW_PROMPT=${prompt}`,
```
If `prompt` contains newlines or shell metacharacters, Docker CLI may misinterpret arguments. Use `--env-file` or validate input.

### 3.2 Mount Security

**File**: `src/agent/container.ts:96-104`, `src/config/schema.ts:81-86`

| Finding | Severity |
|---|---|
| Default behavior: if `allowedRoots` is empty, **all mounts are allowed** | **CRITICAL** |
| `blockedPatterns` uses substring matching (`.ssh` matches `/var/flashdata`) | HIGH |
| No path traversal prevention (symlink following, `../` sequences) | HIGH |
| No `path.resolve()` canonicalization before checking | HIGH |

**Default blocked patterns** are too narrow:
```typescript
blockedPatterns: ['.ssh', '.gnupg', '.aws', 'credentials']
```
Missing: `.config/gcloud`, `.azure`, `.kube`, `.docker`, `.npmrc`, `.env`, browser profile directories, password manager databases.

### 3.3 IPC Security

**File**: `src/ipc/watcher.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| No Zod schema validation on parsed IPC JSON | **CRITICAL** | 67 |
| No IPC message size limit | HIGH | — |
| No per-agent rate limiting | HIGH | — |
| Files deleted even if dispatch fails (message loss) | MEDIUM | 78 |
| Admin group hardcoded to `'main'` only | MEDIUM | 88 |
| Task ID guessing possible (integer enumeration) | MEDIUM | 102-108 |

### 3.4 Telegram Bot

**File**: `src/channels/telegram.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| Empty `allowedUsers` = **bot open to everyone** (warning only, not fatal) | **CRITICAL** | 31-33 |
| No per-user rate limiting | HIGH | 36-48 |
| No message size limit before passing to agent | HIGH | 45 |
| Raw user text passed directly to agent prompt | HIGH | 45 |

### 3.5 Agent / LLM Security

**File**: `container/agent/src/index.ts`, `container/agent/src/agent.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| Prompt built via string concatenation (not SDK message format) | **CRITICAL** | index.ts:25-30 |
| Conversation context injected as plain text (injection vector) | **CRITICAL** | index.ts:25-30 |
| Agent is placeholder — all SDK integration security TBD | HIGH | agent.ts |
| No output sanitization before IPC dispatch | HIGH | — |

**Current prompt construction** (vulnerable):
```typescript
let fullPrompt = ''
if (context) {
  fullPrompt += `<conversation_context>\n${context}\n</conversation_context>\n\n`
}
fullPrompt += prompt
```
When Claude SDK is integrated, use the native message array format with explicit `user`/`assistant` roles instead.

### 3.6 MCP Tools

**File**: `container/agent/src/mcp.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| `schedule_task` allows arbitrary cron expressions (no frequency limit) | **CRITICAL** | 56-81 |
| No message size limit on `send_message` | HIGH | 36-54 |
| HTML content in `send_message` not validated against tag whitelist | MEDIUM | 42 |
| Authorization check is in IPC watcher, not at MCP tool level | MEDIUM | — |

**Attack scenario**: Agent creates a `* * * * *` cron task that spawns a new agent every minute, each making API calls — exhausting your Anthropic API budget in hours.

### 3.7 Database & Secrets

**Files**: `src/db/index.ts`, `src/config/loader.ts`

| Finding | Severity |
|---|---|
| SQL queries are parameterized — **no SQL injection** | POSITIVE |
| Database file created with default umask (potentially world-readable) | HIGH |
| Config file (may contain Telegram token) created with default umask | HIGH |
| No encryption at rest for database or config | MEDIUM |
| No log rotation; logs may contain user messages | MEDIUM |

### 3.8 Scheduler

**File**: `src/scheduler/index.ts`

| Finding | Severity | Line(s) |
|---|---|---|
| Invalid cron expressions silently fail (no user feedback) | MEDIUM | 53-60 |
| No maximum task frequency validation | HIGH | — |
| No limit on total number of scheduled tasks | MEDIUM | — |
| Task prompts can contain injection payloads for future agent runs | HIGH | — |

---

## 4. Modern AI Sandboxing Research

### Anthropic's sandbox-runtime

Anthropic open-sourced [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime) which enforces filesystem and network restrictions at the OS level:

- **Linux**: Uses [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`) for namespace isolation
- **Filesystem**: Deny-only reads (block sensitive paths), allow-only writes (explicit working directories)
- **Network**: All traffic routed through Unix socket to host-side proxies with domain allowlists
- **Result**: 84% reduction in permission prompts while maintaining security

**Relevant for Klaw**: Could be integrated inside the agent container as an additional inner sandbox layer around tool execution.

### Container Isolation Technologies

| Technology | Isolation | Startup | Overhead | Best For |
|---|---|---|---|---|
| **Docker** (current) | Namespace/cgroup only | Fast | Minimal | Development only |
| **gVisor** (`runsc`) | User-space kernel | Fast | 10-30% I/O | Drop-in Docker improvement |
| **Kata Containers** | Full VM per container | 150-300ms | Moderate | Multi-tenant production |
| **Firecracker** | MicroVM | ~125ms | <5 MiB/VM | **Gold standard** for untrusted code |

**Recommendation**: Use gVisor as a Docker runtime (`--runtime=runsc`) for a low-effort security upgrade. For maximum isolation, move to Firecracker microVMs.

### MCP Security Landscape (2025-2026)

Known attack vectors (Palo Alto Unit 42, Pillar Security):

- **Tool Poisoning**: Malicious MCP servers inject hidden instructions in tool descriptions
- **Rug Pull**: Servers modify tool definitions between sessions
- **Prompt Injection via Tool Results**: Tool outputs contain injection payloads
- **Real CVEs**: Anthropic's own Git MCP server had 3 RCE vulnerabilities; `mcp-remote` (CVSS 9.6) compromised 437K+ environments

**Klaw's MCP tools are self-hosted** (good), but tool outputs should still be treated as untrusted.

---

## 5. Prompt Injection Defense Patterns

From the 2025 paper "Design Patterns for Securing LLM Agents against Prompt Injections" (Beurer-Kellner et al.):

| Pattern | How It Works | Applicability to Klaw |
|---|---|---|
| **Action-Selector** | LLM picks from fixed menu, not free-form tools | High — limit MCP tools to a known set |
| **Plan-Then-Execute** | Separate planning and execution passes | Medium — adds latency |
| **Dual LLM** | Privileged LLM coordinates quarantined LLM | Low — cost/complexity |
| **Context Minimization** | Reduce untrusted content per LLM call | High — don't pass full history |
| **Structured Output** | Schema-validated responses before execution | **High — enforce on all tool calls** |
| **Canary Tokens** | Embed unique tokens; detect if they leak | Easy win — add to system prompt |

### Practical Klaw recommendations

1. **Structured outputs**: When integrating Claude SDK, require tool calls to match Zod schemas before IPC dispatch
2. **Canary token**: Add a unique string to the system prompt; if it appears in `send_message` or file writes, flag the session
3. **Context minimization**: Don't pass full conversation history as plain text; use SDK's native conversation format with role separation

---

## 6. Prioritized Recommendations

### Tier 1: CRITICAL — Fix Before Running on Personal Machine

| # | Fix | File(s) | Effort |
|---|---|---|---|
| 1 | Add Docker resource limits (`--memory=512m`, `--cpus=1`, `--pids-limit=256`) | `src/agent/container.ts` | Low |
| 2 | Add `--cap-drop=ALL --security-opt=no-new-privileges` | `src/agent/container.ts` | Low |
| 3 | Require explicit `allowedRoots` (remove default-allow) | `src/config/schema.ts`, `src/agent/container.ts` | Low |
| 4 | Expand `blockedPatterns` to cover cloud creds, browser data, env files | `src/config/schema.ts` | Low |
| 5 | Use `path.resolve()` + canonical path checking for mounts | `src/agent/container.ts` | Medium |
| 6 | Sanitize env vars passed to `docker run` (reject metacharacters) | `src/agent/container.ts` | Medium |
| 7 | Add network isolation (`--network=none` or custom bridge with egress rules) | `src/agent/container.ts` | Medium |
| 8 | Make empty `allowedUsers` fatal | `src/channels/telegram.ts` | Low |
| 9 | Validate IPC messages with Zod schemas | `src/ipc/watcher.ts` | Medium |
| 10 | Validate cron frequency at task creation (max N runs/hour) | `src/ipc/watcher.ts`, `src/scheduler/index.ts` | Medium |

### Tier 2: HIGH — Fix Before Regular Use

| # | Fix | File(s) |
|---|---|---|
| 11 | Use Claude SDK native message format (not string concat) | `container/agent/src/index.ts` |
| 12 | Add `--read-only` root filesystem + tmpfs for `/tmp` | `src/agent/container.ts` |
| 13 | Add per-user rate limiting on Telegram messages | `src/channels/telegram.ts` |
| 14 | Add message size limits (Telegram: 4096, IPC: 1MB) | Multiple files |
| 15 | Set `chmod 600` on config, database, and profile files | `src/config/loader.ts`, `src/db/index.ts`, `src/agent/onboarding.ts` |
| 16 | Add IPC rate limiting per agent | `src/ipc/watcher.ts` |
| 17 | Move IPC files to processed/failed dirs (don't delete on dispatch) | `src/ipc/watcher.ts` |

### Tier 3: MEDIUM — Harden Over Time

| # | Fix |
|---|---|
| 18 | Custom seccomp profile for agent containers |
| 19 | gVisor (`runsc`) as Docker runtime |
| 20 | Canary token in system prompt |
| 21 | Log rotation + sensitive field redaction (`pino-redact`) |
| 22 | Encrypt database with SQLCipher |
| 23 | Encrypt IPC files with per-session key |
| 24 | Human-in-the-loop confirmation for write operations via Telegram |
| 25 | Anthropic `sandbox-runtime` as inner sandbox inside container |

---

## 7. Hardened Docker Run Template

Replace the current `docker run` invocation in `src/agent/container.ts` with:

```bash
docker run --rm \
  # Resource limits
  --memory=512m --memory-swap=512m \
  --cpus=1.0 \
  --pids-limit=256 \
  --ulimit nofile=1024:1024 \
  --ulimit nproc=128:128 \
  \
  # Security hardening
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=100m \
  --user 1000:1000 \
  \
  # Network isolation (create network with: docker network create --internal agent-net)
  --network=agent-net \
  \
  # Mounts (read-only where possible)
  -v "${globalDir}:/agent/global:ro" \
  -v "${groupDir}:/agent/group:ro" \
  -v "${sessionDir}:/agent/.claude" \
  -v "${ipcDir}:/agent/ipc" \
  \
  # Environment (validated, no metacharacters)
  --env-file "${envFilePath}" \
  \
  klaw-agent
```

For network egress to only allow the Anthropic API:

```bash
# Create isolated network
docker network create --internal agent-net

# Run a proxy sidecar that only forwards to api.anthropic.com
# (or use iptables rules on the host)
```

---

## 8. Sources

### AI Sandboxing
- [Anthropic Engineering: Claude Code Sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)
- [Anthropic sandbox-runtime (GitHub)](https://github.com/anthropic-experimental/sandbox-runtime)
- [Northflank: How to Sandbox AI Agents](https://northflank.com/blog/how-to-sandbox-ai-agents)
- [DEV Community: gVisor vs Kata vs Firecracker](https://dev.to/agentsphere/choosing-a-workspace-for-ai-agents-the-ultimate-showdown-between-gvisor-kata-and-firecracker-b10)

### Prompt Injection
- [Simon Willison: The Lethal Trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)
- [Simon Willison: Design Patterns for Securing LLM Agents](https://simonwillison.net/2025/Jun/13/prompt-injection-design-patterns/)
- [OpenAI: Understanding Prompt Injections](https://openai.com/index/prompt-injections/)
- [Beurer-Kellner et al.: Design Patterns (arXiv)](https://arxiv.org/abs/2506.08837)

### Docker Security
- [OWASP: Docker Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html)
- [Docker Security Hardening 2026](https://johal.in/docker-security-hardening-implementing-rootless-containers-and-seccomp-profiles-2026-3/)
- [Docker Docs: Seccomp Profiles](https://docs.docker.com/engine/security/seccomp/)
- [Docker Docs: User Namespace Remapping](https://docs.docker.com/engine/security/userns-remap/)

### MCP Security
- [Palo Alto Unit 42: MCP Attack Vectors](https://unit42.paloaltonetworks.com/model-context-protocol-attack-vectors/)
- [Pillar Security: MCP Risks](https://www.pillar.security/blog/the-security-risks-of-model-context-protocol-mcp)
- [Practical DevSecOps: MCP Vulnerabilities 2026](https://www.practical-devsecops.com/mcp-security-vulnerabilities/)

### Personal System Risks
- [Obsidian Security: Security for AI Agents](https://www.obsidiansecurity.com/blog/security-for-ai-agents)
- [Palo Alto Unit 42: Agentic AI Threats](https://unit42.paloaltonetworks.com/agentic-ai-threats/)
- [Security Boulevard: Nx s1ngularity Credential Leak](https://securityboulevard.com/2025/08/the-nx-s1ngularity-attack-inside-the-credential-leak/)
