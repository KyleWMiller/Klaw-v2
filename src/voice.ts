import { dirname } from "path";
import { config } from "./config.ts";
import { prepareTempPath, cleanupTempFile } from "./media.ts";

/** Piper needs LD_LIBRARY_PATH set to its install dir for shared libs. */
function piperEnv(): Record<string, string | undefined> {
  const piperDir = dirname(config.PIPER_CLI_PATH);
  return {
    ...process.env,
    LD_LIBRARY_PATH: piperDir + (process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""),
  };
}

/**
 * Transcribe an OGG/Opus voice file to text using whisper.cpp.
 * Pipeline: OGG → WAV (ffmpeg) → text (whisper-cli)
 */
export async function transcribe(oggPath: string): Promise<string> {
  const wavPath = prepareTempPath("wav");

  try {
    // Convert OGG to 16kHz mono WAV
    const ffmpeg = Bun.spawn(
      ["ffmpeg", "-y", "-i", oggPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { stdout: "pipe", stderr: "pipe" }
    );

    const ffmpegStderr = await new Response(ffmpeg.stderr).text();
    const ffmpegExit = await ffmpeg.exited;

    if (ffmpegExit !== 0) {
      throw new Error(`ffmpeg conversion failed (exit ${ffmpegExit}): ${ffmpegStderr}`);
    }

    // Transcribe with whisper
    const whisper = Bun.spawn(
      [config.WHISPER_CLI_PATH, "-m", config.WHISPER_MODEL_PATH, "-f", wavPath, "--no-timestamps"],
      { stdout: "pipe", stderr: "pipe" }
    );

    const [whisperStdout, whisperStderr] = await Promise.all([
      new Response(whisper.stdout).text(),
      new Response(whisper.stderr).text(),
    ]);

    const whisperExit = await whisper.exited;

    if (whisperStderr.trim()) {
      console.log("[whisper]", whisperStderr.trim());
    }

    if (whisperExit !== 0) {
      throw new Error(`whisper-cli failed (exit ${whisperExit}): ${whisperStderr}`);
    }

    const text = whisperStdout.trim();
    if (!text) {
      throw new Error("whisper-cli returned empty transcription");
    }

    return text;
  } finally {
    cleanupTempFile(wavPath);
  }
}

/**
 * Synthesize text to an OGG/Opus voice file using Piper TTS.
 * Pipeline: text → WAV (piper) → OGG (ffmpeg)
 * Returns the path to the OGG file. Caller is responsible for cleanup.
 */
export async function synthesize(text: string): Promise<string> {
  const wavPath = prepareTempPath("wav");
  const oggPath = prepareTempPath("ogg");

  try {
    // Build piper args
    const piperArgs = [
      "--model", config.PIPER_VOICE_PATH,
      "--output_file", wavPath,
    ];
    if (config.PIPER_SPEAKER != null) {
      piperArgs.push("--speaker", String(config.PIPER_SPEAKER));
    }

    // Pipe text to piper stdin (needs LD_LIBRARY_PATH for shared libs)
    const piper = Bun.spawn([config.PIPER_CLI_PATH, ...piperArgs], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: piperEnv(),
    });

    piper.stdin.write(text);
    piper.stdin.end();

    const piperStderr = await new Response(piper.stderr).text();
    const piperExit = await piper.exited;

    if (piperStderr.trim()) {
      console.log("[piper]", piperStderr.trim());
    }

    if (piperExit !== 0) {
      throw new Error(`piper failed (exit ${piperExit}): ${piperStderr}`);
    }

    // Convert WAV to OGG/Opus for Telegram
    const ffmpeg = Bun.spawn(
      ["ffmpeg", "-y", "-i", wavPath, "-c:a", "libopus", oggPath],
      { stdout: "pipe", stderr: "pipe" }
    );

    const ffmpegStderr = await new Response(ffmpeg.stderr).text();
    const ffmpegExit = await ffmpeg.exited;

    if (ffmpegExit !== 0) {
      throw new Error(`ffmpeg OGG conversion failed (exit ${ffmpegExit}): ${ffmpegStderr}`);
    }

    return oggPath;
  } finally {
    cleanupTempFile(wavPath);
    // Note: don't clean up oggPath — caller handles it
  }
}
