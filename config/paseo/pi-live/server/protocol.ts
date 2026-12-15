// The socket between pi's /rc extension (config/pi/rc) and this plugin: one JSON object per line.
// The extension keeps its own copy of these shapes; change both together.
import { join } from "node:path";

export function socketDir(): string {
  return join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, "pi-rc");
}

// A pi session ID, as it names the socket.
export const SESSION_ID = /^[\w-]+$/;

export type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** From the plugin. The extension answers each with a `reply` of the same `id`. */
export type Request =
  | { t: "hello"; id: number; history: boolean }
  // A command runs as `/name args`.
  | { t: "prompt"; id: number; content: PiContent[]; steer: boolean; command: boolean }
  | { t: "abort"; id: number }
  | { t: "model"; id: number; model: string }
  | { t: "thinking"; id: number; level: string }
  // Back to before the user message with this timestamp.
  | { t: "rewind"; id: number; timestamp: number };

/** From the extension. */
export type Message =
  | { t: "reply"; id: number; ok: true; data?: unknown }
  | { t: "reply"; id: number; ok: false; error: string }
  | { t: "event"; event: PiEvent };

/** What a prompt did: started a run, joined the one running, or neither (a command, say). */
export type Delivery = "turn" | "queued" | "none";

export interface ModelInfo {
  id: string; // provider/model
  label: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  contextWindow: number;
}

export interface Hello {
  session: string;
  cwd: string;
  name?: string;
  busy: boolean;
  model?: string;
  thinking: string;
  models: ModelInfo[];
  commands: { name: string; description: string }[];
  entries?: Entry[];
}

export interface Config {
  model?: string;
  thinking: string;
}

/** The current branch, oldest first. Image data is left out. */
export type Entry =
  | { type: "message"; message: PiMessage }
  | { type: "compaction"; id: string; tokensBefore: number };

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "toolCall"; id: string; name: string; arguments: unknown }
  | { type: "image"; mimeType?: string };

/** The parts of pi's messages this plugin reads. */
export interface PiMessage {
  role: string;
  timestamp: number;
  content?: string | Block[];
  stopReason?: string;
  errorMessage?: string;
  // toolResult
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  // bashExecution
  command?: string;
  output?: string;
  exitCode?: number;
  cancelled?: boolean;
  // custom
  customType?: string;
  display?: boolean;
}

export type PiEvent =
  | { type: "agent_start" }
  | { type: "agent_settled"; aborted: boolean }
  // Sent while it streams, then once with `done`.
  | { type: "message"; message: PiMessage; done: boolean }
  // The end leaves out `args`, sent at the start.
  | { type: "tool"; toolCallId: string; toolName: string; args?: unknown; result?: unknown; isError?: boolean; done: boolean }
  | { type: "compaction"; key: string; reason: string; done: boolean; entryId?: string; tokensBefore?: number; error?: string }
  | ({ type: "config" } & Config)
  | { type: "waiting"; title?: string }
  | { type: "waiting_end" }
  // The branch moved in the terminal, by /tree for instance.
  | { type: "tree" };
