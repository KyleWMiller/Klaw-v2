import { config } from "./config.ts";

export interface ClaudeResponse {
  type: string;
  subtype: string;
  is_error: boolean;
  duration_ms: number;
  num_turns: number;
  result: string;
  session_id: string;
  total_cost_usd: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
}

// In-memory session ID — single user, so one session is enough
let currentSessionId: string | undefined;

export function getSessionId(): string | undefined {
  return currentSessionId;
}

export function clearSession(): void {
  currentSessionId = undefined;
}

export interface SendOptions {
  model?: string;
  systemPrompt?: string;
  allowedTools?: string[];
  mcpConfig?: string;
  resume?: boolean;
  /** Set to false to prevent updating the shared chat session ID (used by scheduler). */
  updateSession?: boolean;
}

export async function send(
  message: string,
  opts: SendOptions = {}
): Promise<ClaudeResponse> {
  const args = ["-p", message, "--output-format", "json"];

  if (opts.model) {
    args.push("--model", opts.model);
  }

  if (opts.systemPrompt) {
    args.push("--append-system-prompt", opts.systemPrompt);
  }

  if (opts.allowedTools?.length) {
    args.push("--allowedTools", opts.allowedTools.join(","));
  }

  if (opts.mcpConfig) {
    args.push("--mcp-config", opts.mcpConfig);
  }

  // Extend sandbox to additional directories from config
  if (config.CLAUDE_EXTRA_DIRS) {
    for (const dir of config.CLAUDE_EXTRA_DIRS.split(",").map((d) => d.trim()).filter(Boolean)) {
      args.push("--add-dir", dir);
    }
  }

  // Resume existing session if available and not explicitly disabled
  if (opts.resume !== false && currentSessionId) {
    args.push("--resume", currentSessionId);
  }

  const proc = Bun.spawn(["claude", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LANG: "en_US.UTF-8" },
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;

  if (stderr.trim()) {
    console.log("[claude]", stderr.trim());
  }

  if (exitCode !== 0) {
    throw new Error(`claude exited with code ${exitCode}: ${stderr || stdout}`);
  }

  const response: ClaudeResponse = JSON.parse(stdout);

  if (response.is_error) {
    throw new Error(`Claude error: ${response.result}`);
  }

  // Update session for next message (skip for task executions)
  if (opts.updateSession !== false) {
    currentSessionId = response.session_id;
  }

  return response;
}
