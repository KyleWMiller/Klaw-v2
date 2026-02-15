# Photos & Documents

Klaw can receive photos and documents via Telegram. Files are downloaded to a temp directory, and Claude reads them using its built-in Read tool. No raw media is stored locally -- Telegram handles long-term file storage via `file_id`.

## How It Works

```
You send a photo or document via Telegram
  -> Klaw downloads the file to /tmp/klaw-media/<uuid>.<ext>
  -> Prompt is built referencing the temp file path
  -> "Read" is added to Claude's allowed tools
  -> Claude uses its Read tool to view the image or document
  -> Response is processed normally (intent tags, token logging, message storage)
  -> Temp file is cleaned up
  -> Telegram file_id is stored in message metadata for future re-download
```

## Supported Types

| Telegram type | What Claude sees | Examples |
|---|---|---|
| **Photos** | Image via Read tool (JPEG, PNG, WebP) | Screenshots, camera photos, diagrams |
| **Documents** | File contents via Read tool | PDFs, text files, CSV, JSON |

Telegram enforces a 20 MB file size limit for bot downloads.

## Cheat Sheet

### Sending Media

Just send a photo or document to the bot. Optionally add a caption to tell Claude what to do with it.

| What you send | What happens |
|---|---|
| Photo (no caption) | Claude describes/analyzes the image |
| Photo + `What breed is this dog?` | Claude views the image and answers your question |
| PDF document | Claude reads the PDF and summarizes it |
| Text file + `Find any bugs in this code` | Claude reads the file and reviews it |
| Photo + `Save this to ~/projects/app/logo.png` | Claude views the image, then saves it to your filesystem |

### Saving Files Locally

By default, received files are temporary -- they're deleted after Claude responds. To persist a file to your local filesystem, explicitly ask Claude to save it. Claude calls the `save_file` MCP tool.

| What you send | What happens |
|---|---|
| Photo + `Save this to ~/Desktop/photo.jpg` | File saved to ~/Desktop/photo.jpg |
| PDF + `Save this to ~/projects/docs/spec.pdf` | File saved with parent dirs created |
| Photo, then later: `Save that last image to ~/notes/diagram.png` | Won't work -- temp file is already cleaned up. Send the photo again with the save instruction. |

The `save_file` tool validates that the source is from `/tmp/klaw-media/` to prevent arbitrary file access. It resolves `~` to your home directory and creates parent directories automatically.

## Storage

### What gets stored

| Where | What | Purpose |
|---|---|---|
| `/tmp/klaw-media/` | Raw file (temp) | Claude reads it during processing, deleted after |
| Oracle `messages.content` | Caption text (e.g. `[Photo] What is this?`) | Searchable by memory system |
| Oracle `messages.metadata` | Telegram file_id, dimensions, MIME type | Re-download from Telegram if needed later |

### Why not store files in the database?

- **Oracle BLOB** would bloat the free-tier DB, and Claude can't read BLOBs directly -- you'd have to extract to filesystem anyway
- **Persistent local files** duplicate what Telegram already stores for free
- **Telegram file_id** is indefinitely valid for bot files -- re-download anytime at ~100ms latency

### Message metadata example

```json
{
  "contentType": "photo",
  "fileId": "AgACAgIAAxkBAAI...",
  "fileUniqueId": "AQADAgAT...",
  "width": 1280,
  "height": 960
}
```

For documents:

```json
{
  "contentType": "document",
  "fileId": "BQACAgIAAxkBAAI...",
  "fileUniqueId": "AgADlwAD...",
  "fileName": "report.pdf",
  "mimeType": "application/pdf",
  "fileSize": 245000
}
```

## MCP Tools

| Tool | Purpose |
|---|---|
| `save_file` | Copy a received file from temp to a local path (only when explicitly requested) |

## Terminal Logs

```
[media] Photo downloaded: /tmp/klaw-media/a1b2c3d4.jpg (1280x960)
Routing: tier=sonnet model=claude-sonnet-4-5-20250929 budget=3.2%
[memory] No relevant memories found
```

For documents:

```
[media] Document downloaded: /tmp/klaw-media/e5f6a7b8.pdf (quarterly-report.pdf, application/pdf)
Routing: tier=sonnet model=claude-sonnet-4-5-20250929 budget=3.5%
```
