import { mkdirSync, unlinkSync } from "fs";

const TEMP_DIR = "/tmp/klaw-media";

// Ensure temp dir exists at import time
mkdirSync(TEMP_DIR, { recursive: true });

export function prepareTempPath(ext: string): string {
  return `${TEMP_DIR}/${crypto.randomUUID()}.${ext}`;
}

const MIME_MAP: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/json": "json",
};

export function inferExtension(
  filePath?: string,
  mimeType?: string
): string {
  if (filePath) {
    const match = filePath.match(/\.(\w+)$/);
    if (match) return match[1]!.toLowerCase();
  }
  if (mimeType) {
    return MIME_MAP[mimeType] ?? "bin";
  }
  return "bin";
}

export function buildMediaPrompt(
  filePath: string,
  opts: { caption?: string; fileName?: string; mediaType?: string } = {}
): string {
  const { caption, fileName, mediaType } = opts;
  const isImage =
    mediaType?.startsWith("image/") ||
    /\.(jpg|jpeg|png|webp|gif)$/i.test(filePath);

  let prompt: string;
  if (isImage) {
    prompt = `The user sent an image. It has been saved to ${filePath} — use your Read tool to view it.`;
  } else if (fileName) {
    prompt = `The user sent a document (${fileName}). It has been saved to ${filePath} — use your Read tool to view it.`;
  } else {
    prompt = `The user sent a file. It has been saved to ${filePath} — use your Read tool to view it.`;
  }

  if (caption) {
    prompt += `\n\nCaption: ${caption}`;
  }

  return prompt;
}

export function cleanupTempFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}
