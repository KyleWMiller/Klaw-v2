# Multi-Modal Support (Photos + Documents)

## Context

Klaw currently handles text-only messages. Users should be able to send photos and documents (PDFs, text files) from their phone via Telegram and have Claude analyze them. Key design questions: how to get files to Claude Code CLI, where to store media, and whether Telegram or another channel (email, HTTP upload) is the right transport.

## Transport Decision: Telegram (already have it)

| Method | Max File Size | Setup | Fit |
|---|---|---|---|
| **Telegram bot (grammY)** | 20 MB | Already running | Best — zero new infra, covers photos + docs |
| Email (IMAP polling) | ~25 MB | New IMAP client, polling loop, MIME parsing | Overkill — adds complexity for same result |
| HTTP upload endpoint | Unlimited | New Bun.serve, phone needs browser access | Good fallback for >20 MB files only |
| Taildrop / KDE Connect | Unlimited | External app install | Manual workflow, not integrated |

**Verdict:** Telegram is the primary channel. 20 MB covers virtually all phone photos and documents. If a >20 MB use case appears later, add a simple Bun HTTP upload endpoint as a secondary option.

## How Files Reach Claude Code CLI

Claude Code's built-in **Read tool** can read images and PDFs natively from the filesystem. The approach:

1. Download file from Telegram to `/tmp/klaw-media/<uuid>.<ext>`
2. Reference the file path in the prompt text
3. Add `"Read"` to `--allowedTools` so Claude can access it
4. Claude uses Read tool to view the image/document — no API changes needed

No `--input-format stream-json`, no Files API upload, no base64 encoding. Just a temp file and a prompt.

## Storage Decision: Temp Filesystem + Telegram file_id

**Don't persist raw media locally.**

| Approach | Pros | Cons |
|---|---|---|
| **Oracle BLOB** | Queryable, backed up | Bloats free-tier DB; Claude can't read BLOBs directly |
| **Persistent filesystem** | Fast reads | Needs cleanup; duplicates Telegram storage |
| **Temp file + Telegram file_id** | DB stays lean; Telegram handles persistence for free | Re-download latency if needed (~100ms) |

- Temp file in `/tmp/klaw-media/` — exists only during Claude processing, cleaned up after
- Telegram `file_id` stored in the existing `metadata JSON` column on `messages` — Telegram retains bot files indefinitely, re-downloadable anytime
- Claude's text response stored as message `content` — searchable by memory system
- grammY `@grammyjs/files` plugin for easy downloads (`file.download(path)`)

## Architecture

```
User sends photo/document via Telegram
  → grammY handler (message:photo or message:document)
  → Download to /tmp/klaw-media/<uuid>.<ext> via @grammyjs/files
  → Build prompt: "The user sent an image at /tmp/klaw-media/xxx.jpg. Caption: ..."
  → send() with allowedTools including "Read"
  → Claude uses Read tool to view the file
  → Post-process: intent tags, token logging, message storage (with file_id metadata)
  → Clean up temp file
  → Send response to user
```

## Explicit File Save: `save_file` MCP Tool

By default, received files are temp-only (cleaned up after Claude responds). To persist a file to the local filesystem, the user must explicitly ask (e.g., "save that photo to ~/projects/app/logo.png"). Claude then calls the `save_file` MCP tool.

**Security model:** The tool is always registered in the MCP server but Claude only invokes it when the user explicitly requests it. Single-user bot, so no additional auth needed — the trust boundary is the Telegram user ID check.

**MCP tool: `save_file`**
- Inputs: `source_path` (temp file path), `destination_path` (where to save)
- Copies file from `/tmp/klaw-media/` to the destination
- Creates parent directories if needed (`mkdir -p`)
- Returns confirmation with the final path
- Validates `source_path` starts with `/tmp/klaw-media/` to prevent arbitrary file reads

**Flow:**
```
User: "save that image to ~/projects/app/assets/diagram.png"
  → Claude calls save_file(source: "/tmp/klaw-media/abc.jpg", dest: "~/projects/app/assets/diagram.png")
  → MCP tool copies file, creates dirs as needed
  → Claude confirms: "Saved to ~/projects/app/assets/diagram.png"
  → Temp file still cleaned up normally after response
```

The tool is added to `src/mcp/server.ts` alongside existing tools and included in the `allowedTools` list for media messages.

## Dependency

- `bun add @grammyjs/files` — grammY plugin for downloading files to disk

## Files to Create

### `src/media.ts`

```
downloadTelegramFile(bot, fileId, ext): Promise<{ path: string; cleanup: () => void }>
  - Ensures /tmp/klaw-media/ exists
  - Downloads via bot.api.getFile() + file.download() (from @grammyjs/files)
  - Returns { path: "/tmp/klaw-media/<uuid>.<ext>", cleanup: () => unlink(path) }

inferExtension(filePath, mimeType?): string
  - Maps Telegram file_path or MIME type to extension (.jpg, .png, .pdf, .txt, etc.)

buildMediaPrompt(filePath, caption?, mediaType?): string
  - "The user sent an image saved at <path>. Caption: <caption>"
  - "The user sent a document (<filename>) saved at <path>. Caption: <caption>"
```

## Files to Modify

### `src/mcp/server.ts` — Add `save_file` tool

```
server.registerTool("save_file", ...)
  - inputSchema: { source_path: string, destination_path: string }
  - Validates source_path starts with "/tmp/klaw-media/"
  - Resolves ~ in destination_path to home dir
  - Creates parent dirs (mkdir -p via Bun)
  - Copies file: Bun.write(dest, Bun.file(source))
  - Returns "File saved to <dest>" or error
```

### `src/telegram.ts`

**Refactor**: Extract shared post-processing logic from the `message:text` handler into a helper so all three handlers (text, photo, document) share it.

```
handleResponse(chatId, response, opts: { userContent, model, metadata? })
  - parseIntentTags
  - fire-and-forget: logTokenUsage, storeMessage (user + assistant), processIntentTags
  - sendChunked
```

**Add** `bot.on("message:photo", ...)`:
- `ctx.message.photo.at(-1)` for largest size
- Download via `downloadTelegramFile()`
- `buildMediaPrompt(path, ctx.message.caption)`
- `send(prompt, { ..., allowedTools: ["Read", ...mcpTools] })`
- Store user message with metadata: `{ contentType: "photo", fileId, fileUniqueId, width, height }`
- Cleanup temp file in `finally`

**Add** `bot.on("message:document", ...)`:
- Same flow with `ctx.message.document.file_id`
- Metadata: `{ contentType: "document", fileId, fileUniqueId, fileName, mimeType, fileSize }`

**Setup**: Call `bot.api.config.use(hydrateFiles(token))` during bot init for the files plugin.

### `src/db/conversations.ts`

- Add `metadata?: Record<string, any>` to `Message` interface
- Bind `JSON.stringify(metadata)` to `:metadata` in the INSERT
- No schema migration — `metadata JSON` column already exists and is unused

### `src/agent.ts` — No changes

Prompt is still a string. It just references a file path.

### `src/memory.ts` — No changes

`buildMemoryContext(text)` gets the caption text for search. Image content doesn't participate in memory retrieval.

## allowedTools

```typescript
// Only for messages with attachments — add "Read" + "save_file" for file access
const mediaAllowedTools = ["Read", ...mcpTools]; // mcpTools already includes mcp__klaw__save_file
// Text-only messages keep current MCP-only list (save_file still available but Read is not)
const textAllowedTools = [...mcpTools];
```

## Message Storage

Photo message row:

| Column | Value |
|---|---|
| `role` | `user` |
| `content` | `[Photo] What breed is this dog?` |
| `metadata` | `{ "contentType": "photo", "fileId": "AgACAgIAA...", "fileUniqueId": "AQADAgAT...", "width": 1280, "height": 960 }` |

## Verification

1. Send a photo → Claude describes it → response in Telegram
2. Send a photo with caption → Claude sees both image and caption
3. Send a PDF → Claude reads and summarizes
4. Send a text file → Claude reads contents and responds
5. `/tmp/klaw-media/` empty after each message (cleanup works)
6. `SELECT metadata FROM messages` shows file_id populated
7. Memory context still works for caption text
8. Send a photo + "save this to ~/test-image.jpg" → file appears at ~/test-image.jpg
9. Attempt save_file with source outside `/tmp/klaw-media/` → rejected
