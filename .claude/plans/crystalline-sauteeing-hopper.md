# Phase 6: Voice + Proactive Features

## Context

Phases 1–5 are complete (agent core, routing, memory, scheduler, media). This phase adds:
- **Voice STT** — transcribe incoming voice messages via whisper.cpp
- **Voice TTS** — respond with voice messages via Piper TTS (local)
- **Proactive outreach** — morning briefing and smart check-in via Telegram commands

## Setup Script: `scripts/setup-voice.sh`

Single idempotent script that installs both whisper.cpp (STT) and Piper TTS. Add `"setup:voice": "bash scripts/setup-voice.sh"` to `package.json`.

**whisper.cpp** — clone, build from source, install binary, download `small.en` model:
- Binary: `whisper-cli` → `/usr/local/bin/`
- Model: `~/.klaw2/models/ggml-small.en.bin`

**Piper TTS** — download pre-built binary + voice model:
- Binary: download `piper_linux_x86_64.tar.gz` from [rhasspy/piper releases](https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz), extract `piper` → `/usr/local/bin/`
- Voice: download `en_US-lessac-medium.onnx` + `.onnx.json` from [Hugging Face piper-voices](https://huggingface.co/rhasspy/piper-voices) → `~/.klaw2/models/`
- Usage: `echo "text" | piper --model ~/.klaw2/models/en_US-lessac-medium.onnx --output_file out.wav`

All paths configurable via env vars (`WHISPER_DIR`, `INSTALL_DIR`, `MODEL_DIR`, `PIPER_VOICE`).

### Customizing the Piper Voice

Document in `docs/voice.md`:

The default voice is `en_US-lessac-medium` — a neutral American English voice. To change it:

1. Browse available voices at https://huggingface.co/rhasspy/piper-voices/tree/main
2. Each voice has a quality tier: `low`, `medium`, `high` (higher = better quality, slower)
3. Download the `.onnx` and `.onnx.json` files for the voice you want to `~/.klaw2/models/`
4. Set `PIPER_VOICE_PATH` in `.env` to the `.onnx` file path

Example voices:
| Voice | Description | Speed |
|---|---|---|
| `en_US-lessac-medium` | Neutral US English (default) | Fast |
| `en_US-lessac-high` | Higher quality variant | Moderate |
| `en_US-amy-medium` | Female British English | Fast |
| `en_US-ryan-medium` | Male US English | Fast |
| `en_GB-alba-medium` | Female Scottish English | Fast |

Multi-speaker models: Some voices support multiple speakers. Use `PIPER_SPEAKER` env var (numeric speaker ID, default 0). Add `--speaker $PIPER_SPEAKER` to the Piper command if set.

To preview a voice locally: `echo "Hello, this is a test." | piper --model ~/.klaw2/models/en_US-lessac-medium.onnx --output_file test.wav && ffplay test.wav`

## Implementation

### 1. Config — add voice env vars (`src/config.ts`)

```typescript
WHISPER_CLI_PATH: z.string().default("whisper-cli"),
WHISPER_MODEL_PATH: z.string().default(`${process.env.HOME}/.klaw2/models/ggml-small.en.bin`),
PIPER_CLI_PATH: z.string().default("piper"),
PIPER_VOICE_PATH: z.string().default(`${process.env.HOME}/.klaw2/models/en_US-lessac-medium.onnx`),
PIPER_SPEAKER: z.coerce.number().optional(),  // for multi-speaker models
```

### 2. Voice module — new file (`src/voice.ts`)

**`transcribe(oggPath): Promise<string>`** — STT pipeline:
1. `ffmpeg -y -i <ogg> -ar 16000 -ac 1 -c:a pcm_s16le <wav>` (OGG → WAV)
2. `whisper-cli -m <model> -f <wav> --no-timestamps` (WAV → text)
3. Parse stdout, trim whitespace, clean up WAV temp file
4. Uses `Bun.spawn` for both. WAV temp file in `/tmp/klaw-media/`.

**`synthesize(text): Promise<string>`** — TTS pipeline:
1. `echo "text" | piper --model <voice> --output_file <wav>` (text → WAV)
2. `ffmpeg -y -i <wav> -c:a libopus <ogg>` (WAV → OGG/Opus for Telegram)
3. Returns path to OGG file. Caller cleans up.
4. Uses `Bun.spawn`. Temp files in `/tmp/klaw-media/`.

Both functions throw with clear messages if binaries are missing.

### 3. Voice handler (`src/telegram.ts`)

Modality matching: voice in → voice out, text in → text out.

Add `bot.on("message:voice", ...)`:

1. Download voice OGG via `@grammyjs/files` (same pattern as photo/document)
2. Transcribe with `transcribe(oggPath)`
3. Route through standard pipeline: `selectModel` → `buildMemoryContext` → `send()`
4. Post-process: `parseIntentTags`, log tokens, store messages, process intents (same as `handleResponse` but without `sendChunked`)
5. Synthesize Claude's text response with `synthesize(responseText)` → send OGG via `bot.api.sendVoice(chatId, inputFile)`
6. If TTS fails, fall back to text via `sendChunked`
7. User message stored as `[Voice] <transcription>`
8. Metadata: `{ contentType: "voice", fileId, fileUniqueId, duration, transcription }`
9. Cleanup all temp files in `finally`

### 4. Proactive commands (`src/telegram.ts`)

**`/briefing [HH:MM|off]`** — morning briefing cron task:
- Default: 9:00 daily. Optional time arg (e.g., `/briefing 07:30`).
- `/briefing off` cancels the task.
- Uses `upsertTaskByName("morning-briefing", ...)` to avoid duplicates.

Briefing prompt template:
```
You are Klaw, a personal AI assistant. It's time for the daily morning briefing.
Use recall_memory to check for active goals, recent events, and anything the user should know about today.
Then use send_message to send a concise morning briefing to the user.
Keep it brief — 3-5 bullet points max. Include any upcoming deadlines from goals.
If there's nothing notable, send a short "all clear" message.
```

**`/checkin [Nh|off]`** — periodic smart check-in:
- Default: every 4 hours. Optional interval (e.g., `/checkin 6h`).
- `/checkin off` cancels the task.
- Uses `upsertTaskByName("smart-checkin", ...)`.

Check-in prompt template:
```
You are Klaw, a personal AI assistant. This is a periodic check-in evaluation.
Use recall_memory to review recent context — goals, deadlines, recent conversations.
Decide whether the user would benefit from a message right now. Reasons to reach out:
- An upcoming deadline (within 24 hours)
- A follow-up on something discussed recently
- A goal that hasn't been updated in a while
If you decide to reach out, use send_message with something helpful and contextual.
If there's nothing worth interrupting the user about, do NOT send a message — just respond with "No check-in needed."
```

### 5. Task upsert helper (`src/db/tasks.ts`)

Add `upsertTaskByName(name, type, schedule, prompt, nextRun)` — finds existing active/paused task by name, updates if found, creates if not. Also add `cancelTaskByName(name)` for the `/off` variants.

## Files Modified

| File | Change |
|---|---|
| `scripts/setup-voice.sh` | **New** — idempotent whisper.cpp + Piper TTS setup |
| `docs/voice.md` | **New** — voice customization guide (Piper voice selection, multi-speaker) |
| `package.json` | Add `setup:voice` script |
| `src/config.ts` | Add `WHISPER_*` and `PIPER_*` env vars |
| `src/voice.ts` | **New** — `transcribe()` + `synthesize()` |
| `src/telegram.ts` | Add voice handler, `/briefing` command, `/checkin` command |
| `src/db/tasks.ts` | Add `upsertTaskByName()`, `cancelTaskByName()` |

## Verification

1. **STT**: Send voice message → bot transcribes → text response based on transcription
2. **TTS**: Same voice message → bot also sends back a voice message with the response
3. **TTS failure**: If Piper not installed, voice handler still works (text-only response, warning logged)
4. **Briefing**: `/briefing` → task created → scheduler fires at 9am → briefing arrives
5. **Briefing custom time**: `/briefing 07:30` → cron set to 7:30
6. **Briefing off**: `/briefing off` → task cancelled
7. **Check-in**: `/checkin` → interval task created → periodic evaluation
8. **Check-in off**: `/checkin off` → task cancelled
9. **No whisper**: Voice handler returns error "Voice transcription not available"
