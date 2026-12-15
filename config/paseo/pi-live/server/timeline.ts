// pi's messages and tool calls as Paseo timeline items, after Paseo's own pi provider.
import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { Block, PiMessage } from "./protocol";

type JsonValue = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];
type Args = Record<string, unknown>;

export function messageText(content: PiMessage["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((block) => (block.type === "text" ? block.text : block.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

// Pi's tool results are `{ content, details }`; the text is what the tool returned.
function resultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  const content = (result as { content?: Block[] } | null)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return text || undefined;
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const num = (value: unknown) => (typeof value === "number" ? value : undefined);

export function toolDetail(name: string, args: unknown, result?: unknown): ProviderToolCallDetail {
  const a = (args && typeof args === "object" ? args : {}) as Args;
  const output = resultText(result);
  const path = str(a.path);
  switch (name) {
    case "bash":
      if (str(a.command) !== undefined) return { type: "shell", command: a.command as string, output };
      break;
    case "read":
      if (path) return { type: "read", filePath: path, content: output, offset: num(a.offset), limit: num(a.limit) };
      break;
    case "edit": {
      const first = Array.isArray(a.edits) ? (a.edits[0] as Args | undefined) : undefined;
      const diff = str((result as { details?: { diff?: unknown } } | undefined)?.details?.diff);
      if (path) {
        return { type: "edit", filePath: path, oldString: str(first?.oldText), newString: str(first?.newText), unifiedDiff: diff };
      }
      break;
    }
    case "write":
      if (path) return { type: "write", filePath: path, content: str(a.content) };
      break;
    case "grep":
    case "find":
      if (str(a.pattern) !== undefined) {
        return { type: "search", query: a.pattern as string, toolName: name === "grep" ? "grep" : "glob", content: output };
      }
      break;
    case "ls":
      return { type: "search", query: path ?? ".", content: output };
  }
  return { type: "unknown", input: (args ?? null) as JsonValue, output: (output ?? null) as JsonValue };
}

interface TodoTask {
  id: number;
  subject: string;
  status: string;
  activeForm?: string;
}

// rpiv-todo's list after a call, which Paseo shows as its own todo card.
function todoItem(callId: string, result: unknown): ProviderTimelineItem | undefined {
  const tasks = (result as { details?: { tasks?: TodoTask[] } } | undefined)?.details?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  return {
    type: "todo",
    id: `todo:${callId}`,
    items: tasks
      .filter((task) => task.status !== "deleted")
      .map((task) => ({
        id: String(task.id),
        text: task.subject,
        status: task.status === "in_progress" || task.status === "completed" ? task.status : "pending",
        completed: task.status === "completed",
        ...(task.activeForm ? { activeForm: task.activeForm } : {}),
      })),
  };
}

export type ToolState = { status: "running"; result?: unknown } | { status: "done"; result: unknown; isError: boolean };

export function toolItems(callId: string, name: string, args: unknown, state: ToolState): ProviderTimelineItem[] {
  if (name === "todo" && !(state.status === "done" && state.isError)) {
    const todo = state.status === "done" ? todoItem(callId, state.result) : undefined;
    return todo ? [todo] : [];
  }
  const base = { type: "tool_call" as const, id: `tool:${callId}`, callId, name, detail: toolDetail(name, args, state.result) };
  if (state.status === "running") return [{ ...base, status: "running", error: null }];
  if (state.isError) return [{ ...base, status: "failed", error: (resultText(state.result) ?? "Tool call failed") as JsonValue }];
  return [{ ...base, status: "completed", error: null }];
}

/**
 * The items for one message. A tool call's arguments are kept in `args` for its result, which
 * names the tool but not what it was called with.
 */
export function messageItems(message: PiMessage, args: Map<string, unknown>): ProviderTimelineItem[] {
  const ts = message.timestamp;
  switch (message.role) {
    case "user": {
      const text = messageText(message.content);
      return text ? [{ type: "user_message", id: `user:${ts}`, text, revertToken: ts }] : [];
    }
    case "assistant": {
      const items: ProviderTimelineItem[] = [];
      const blocks = Array.isArray(message.content) ? message.content : [];
      blocks.forEach((block, i) => {
        if (block.type === "text" && block.text) items.push({ type: "assistant_message", id: `assistant:${ts}:${i}`, text: block.text });
        else if (block.type === "thinking" && block.thinking) items.push({ type: "reasoning", id: `reasoning:${ts}:${i}`, text: block.thinking });
        else if (block.type === "toolCall") {
          args.set(block.id, block.arguments);
          items.push(...toolItems(block.id, block.name, block.arguments, { status: "running" }));
        }
      });
      if (message.stopReason === "error" && message.errorMessage) items.push({ type: "error", id: `error:${ts}`, message: message.errorMessage });
      return items;
    }
    case "toolResult": {
      if (!message.toolCallId || !message.toolName) return [];
      const result = { content: message.content, details: message.details };
      return toolItems(message.toolCallId, message.toolName, args.get(message.toolCallId), {
        status: "done",
        result,
        isError: Boolean(message.isError),
      });
    }
    case "bashExecution":
      return [
        {
          type: "tool_call",
          id: `bash:${ts}`,
          callId: `bash:${ts}`,
          name: "bash",
          status: message.cancelled ? "canceled" : "completed",
          detail: { type: "shell", command: message.command ?? "", output: message.output, exitCode: message.exitCode ?? null },
          error: null,
        },
      ];
    case "custom": {
      const text = messageText(message.content);
      if (!message.display || !text) return [];
      const name = message.customType ?? "message";
      return [
        {
          type: "tool_call",
          id: `custom:${ts}`,
          callId: `custom:${ts}`,
          name,
          status: "completed",
          detail: { type: "plain_text", label: name, text },
          error: null,
        },
      ];
    }
    default:
      return [];
  }
}
