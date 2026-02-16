# Improve Terminal Readability & Telegram Response Formatting

## Context

Running `klaw start` dumps pino-pretty output to the terminal — every log line includes module name, PID, timestamp with milliseconds, plus all structured context fields expanded on subsequent lines. This makes it hard to follow the message flow (who sent what, which model was selected, when a container spawned/finished). Meanwhile, agent responses are sent to Telegram with `parse_mode: 'HTML'` but the agent outputs Markdown, so formatting like `**bold**` and `` `code` `` renders literally instead of being styled.

## Part 1: Custom Console Transport

Replace pino-pretty (for terminal/dev stdout) with a custom pino transport that shows a compact, scannable activity log.

**Current output (pino-pretty):**
```
[14:23:45.678] INFO (12345): Spawning container agent
    module: "container"
    group: "main"
    model: "haiku"
    modelId: "claude-haiku-4-5"
```

**Target output:**
```
14:23:45 ← main  "hello" from John
14:23:45 ▸ main  haiku (rule: short-simple)
14:23:46 ⚙ main  container spawned
14:23:48 → main  response sent  1.2k↓ 567↑
14:23:48 $ main  proxy closed  1 req
```

### Implementation

1. **Tag key log calls with `event` field** — add `event: 'name'` to the ~12 most important log calls across the message lifecycle. Untagged lines are shown in a dim/compact fallback format (just level + message, no expanded fields).

   Files to modify:
   - `src/agent/router.ts` — `msg-in`, `classify`, `budget-degrade`, `session-degrade`, `container-start`, `msg-out`
   - `src/agent/container.ts` — `container-spawn`, `container-fail`
   - `src/agent/proxy.ts` — `proxy-start`, `proxy-close`
   - `src/channels/telegram.ts` — `bot-connected`
   - `src/ipc/watcher.ts` — `ipc-dispatch`

2. **Create `src/lib/console-transport.ts`** — a pino transport module:
   - Export default function returning a writable stream (via `pino-abstract-transport` or raw Transform stream)
   - Receive parsed JSON log objects from pino
   - For tagged events (`event` field present): render using event-specific format (icon, group, description, key details — all on one line)
   - For untagged events: show compact `HH:MM:SS level module: message` (no expanded fields) — or suppress at info level and only show warn/error
   - Use ANSI colors: dim for timestamps, cyan for groups, red for errors, yellow for warnings, green for success
   - Respect `NO_COLOR` env var

3. **Update `src/lib/logger.ts`** — replace `pino-pretty` target with `./console-transport.js` in dev mode (and optionally in prod too, since this is a personal assistant running interactively).

### Event Format Table

| Event | Icon | Format |
|-------|------|--------|
| `msg-in` | `←` | `group "text preview" from sender` |
| `classify` | `▸` | `group model (reason)` |
| `budget-degrade` | `▸` | `group model → degraded (budget level)` |
| `session-degrade` | `▸` | `group opus → sonnet (context NN%)` |
| `container-spawn` | `⚙` | `group container spawned` |
| `container-fail` | `✗` | `group container failed: error` |
| `msg-out` | `→` | `group response sent  NNk↓ NNk↑` |
| `proxy-start` | `$` | `group proxy started  limit: NNk` |
| `proxy-close` | `$` | `group proxy closed  N req  NNk↓ NNk↑` |
| `bot-connected` | `✓` | `telegram @username` |
| `ipc-dispatch` | `⚡` | `group action` |

Untagged warn/error lines: `⚠`/`✗` icon + module + message.

## Part 2: Markdown → Telegram HTML

Agent responses contain Markdown (Claude's default output format), but `telegram.ts` sends with `parse_mode: 'HTML'`. This means `**bold**`, `` `code` ``, etc. appear as literal text instead of being rendered.

### Implementation

1. **Create `src/lib/telegram-format.ts`** — simple Markdown→Telegram HTML converter:
   - First: escape `&`, `<`, `>` in the raw text
   - Convert fenced code blocks (` ```lang\n...\n``` `) → `<pre><code class="language-lang">...</code></pre>`
   - Convert inline code (`` `...` ``) → `<code>...</code>`
   - Convert `**bold**` → `<b>bold</b>`
   - Convert `*italic*` → `<i>italic</i>`
   - Convert `~~strike~~` → `<s>strike</s>`
   - Convert `[text](url)` → `<a href="url">text</a>`
   - Convert `> blockquote` lines → `<blockquote>...</blockquote>`
   - Leave lists (`- `, `1. `) as-is (Telegram renders these fine as plain text)
   - Process code blocks first (to avoid converting Markdown syntax inside them)

2. **Update `src/channels/telegram.ts`** — call the converter in `send()` before passing to grammY:
   ```typescript
   async send(chatId: string, message: string): Promise<void> {
     const html = markdownToTelegramHtml(message)
     await this.bot.api.sendMessage(Number(chatId), html, { parse_mode: 'HTML' })
   }
   ```

3. **Fallback**: If the HTML conversion causes a Telegram API error (malformed HTML), retry without `parse_mode` so the message still gets delivered as plain text.

## Files Modified

| File | Change |
|------|--------|
| `src/lib/console-transport.ts` | **New** — custom pino transport |
| `src/lib/telegram-format.ts` | **New** — Markdown→Telegram HTML converter |
| `src/lib/logger.ts` | Replace pino-pretty with console-transport |
| `src/agent/router.ts` | Add `event` tags to ~6 log calls |
| `src/agent/container.ts` | Add `event` tags to 2 log calls |
| `src/agent/proxy.ts` | Add `event` tags to 2 log calls |
| `src/channels/telegram.ts` | Add `event` tag to 1 log call + use telegram-format in send() + fallback |
| `src/ipc/watcher.ts` | Add `event` tag to 1 log call |

## Verification

1. `npm run typecheck` — no type errors
2. `npm run build` — compiles cleanly
3. `klaw start` in foreground — verify clean terminal output, check key events appear with correct icons/format
4. Send a test message via Telegram — verify formatted response (bold, code, etc. render correctly)
5. Send a message that triggers an error — verify error lines appear in red with ✗ icon
6. Check `~/.klaw/logs/klaw.log` — verify file logs still contain full structured JSON
