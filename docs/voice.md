# Voice

Klaw handles voice messages with modality matching: voice in, voice out. Speech-to-text uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and text-to-speech uses [Piper TTS](https://github.com/rhasspy/piper). Both run locally -- no cloud APIs.

## How It Works

```
You send a voice message via Telegram
  -> Klaw downloads the OGG/Opus file to /tmp/klaw-media/<uuid>.ogg
  -> ffmpeg converts OGG to 16kHz mono WAV
  -> whisper-cli transcribes WAV to text
  -> Transcription is routed through the standard pipeline (model selection, memory, Claude)
  -> Claude's text response is synthesized to speech via Piper TTS
  -> ffmpeg converts WAV to OGG/Opus
  -> Voice message is sent back via Telegram
  -> If TTS fails, falls back to text response
  -> All temp files are cleaned up
```

## Cheat Sheet

| What you send | What happens |
|---|---|
| Voice message | Transcribed, processed by Claude, voice response sent back |
| Voice message (whisper not installed) | Error: "Voice transcription not available" |
| Voice message (piper not installed) | Transcription works, falls back to text response |

## Setup

```bash
bun run setup:voice
```

This installs both whisper.cpp and Piper TTS, including default models. The script is idempotent -- safe to run multiple times. See `scripts/setup-voice.sh` for details.

### Setup script env vars

| Env Var | Default | Description |
|---|---|---|
| `WHISPER_DIR` | `~/.klaw2/whisper.cpp` | Where to clone/build whisper.cpp |
| `INSTALL_DIR` | `/usr/local/bin` | Where to install whisper-cli |
| `MODEL_DIR` | `~/.klaw2/models` | Where to store models |
| `WHISPER_MODEL` | `small.en` | Whisper model name |
| `PIPER_VOICE` | `en_US-lessac-medium` | Piper voice name |

### Runtime env vars

| Env Var | Default | Description |
|---|---|---|
| `WHISPER_CLI_PATH` | `whisper-cli` | Path to whisper-cli binary |
| `WHISPER_MODEL_PATH` | `~/.klaw2/models/ggml-small.en.bin` | Path to whisper model |
| `PIPER_CLI_PATH` | `~/.klaw2/piper/piper` | Path to piper binary |
| `PIPER_VOICE_PATH` | `~/.klaw2/models/en_US-lessac-medium.onnx` | Path to piper voice model |
| `PIPER_SPEAKER` | *(unset)* | Speaker ID for multi-speaker models |

## Customizing the Piper Voice

The default voice is `en_US-lessac-medium` -- a neutral American English voice. To change it:

1. Browse available voices at https://huggingface.co/rhasspy/piper-voices/tree/main
2. Each voice has a quality tier: `low`, `medium`, `high` (higher = better quality, slower)
3. Download the `.onnx` and `.onnx.json` files for your chosen voice to `~/.klaw2/models/`
4. Set `PIPER_VOICE_PATH` in `.env` to the `.onnx` file path

### Example Voices

| Voice | Description | Speed |
|---|---|---|
| `en_US-lessac-medium` | Neutral US English (default) | Fast |
| `en_US-lessac-high` | Higher quality variant | Moderate |
| `en_US-amy-medium` | Female British English | Fast |
| `en_US-ryan-medium` | Male US English | Fast |
| `en_GB-alba-medium` | Female Scottish English | Fast |

### Multi-Speaker Models

Some voices support multiple speakers. Set the `PIPER_SPEAKER` env var to a numeric speaker ID (default: 0).

### Preview a Voice

```bash
LD_LIBRARY_PATH=~/.klaw2/piper ~/.klaw2/piper/piper \
  --model ~/.klaw2/models/en_US-lessac-medium.onnx \
  --output_file test.wav <<< "Hello, this is a test."
ffplay test.wav  # or: aplay test.wav
```

### Download a New Voice

```bash
# Example: download en_US-ryan-medium
curl -L -o ~/.klaw2/models/en_US-ryan-medium.onnx \
  "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx?download=true"
curl -L -o ~/.klaw2/models/en_US-ryan-medium.onnx.json \
  "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx.json?download=true"

# Then set in .env:
# PIPER_VOICE_PATH=~/.klaw2/models/en_US-ryan-medium.onnx
```

## Proactive Commands

Voice isn't the only addition in this phase -- Klaw also gained proactive outreach via Telegram commands that create scheduled tasks.

### `/briefing [HH:MM|off]`

Schedules a daily morning briefing. Claude recalls your goals, recent events, and deadlines, then sends a concise summary via Telegram.

| Command | Effect |
|---|---|
| `/briefing` | Daily briefing at 09:00 (default) |
| `/briefing 07:30` | Daily briefing at 07:30 |
| `/briefing off` | Cancel the briefing task |

Re-running `/briefing` with a new time updates the existing task (no duplicates).

### `/checkin [Nh|off]`

Schedules a periodic smart check-in. Claude reviews your context and decides whether to reach out -- it only sends a message when there's something worth saying (upcoming deadline, stale goal, relevant follow-up).

| Command | Effect |
|---|---|
| `/checkin` | Check-in every 4 hours (default) |
| `/checkin 6h` | Check-in every 6 hours |
| `/checkin off` | Cancel the check-in task |

Both commands use `upsertTaskByName` in `src/db/tasks.ts` to avoid creating duplicate tasks.

## Storage

| Where | What | Purpose |
|---|---|---|
| `/tmp/klaw-media/` | OGG + WAV temp files | Processing only, deleted after |
| Oracle `messages.content` | `[Voice] <transcription>` | Searchable by memory system |
| Oracle `messages.metadata` | file_id, duration, transcription | Re-download from Telegram, audit trail |

### Message metadata example

```json
{
  "contentType": "voice",
  "fileId": "AwACAgIAAxkBAAI...",
  "fileUniqueId": "AgADlwAD...",
  "duration": 5,
  "transcription": "Hey, what's on my schedule today?"
}
```

## Terminal Logs

```
[voice] Downloaded: /tmp/klaw-media/a1b2c3d4.ogg (5s)
[whisper] ...
[voice] Transcription: Hey, what's on my schedule today?
Routing: tier=sonnet model=claude-sonnet-4-5-20250929 budget=3.2%
[piper] ...
```

If TTS fails:

```
[voice] TTS failed, falling back to text: piper failed (exit 127): ...
```
