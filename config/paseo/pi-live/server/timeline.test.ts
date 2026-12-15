import { expect, test } from "bun:test";
import { messageItems, toolDetail, toolItems } from "./timeline";

test("a user message keeps its timestamp, to rewind to", () => {
  const items = messageItems({ role: "user", timestamp: 7, content: [{ type: "text", text: "hi" }, { type: "image" }] }, new Map());
  expect(items).toEqual([{ type: "user_message", id: "user:7", text: "hi\n[image]", revertToken: 7 }]);
});

test("an assistant message becomes text, reasoning and running tools, in order", () => {
  const args = new Map<string, unknown>();
  const items = messageItems(
    {
      role: "assistant",
      timestamp: 9,
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "Running it" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
      ],
    },
    args,
  );
  expect(items.map((item) => item.type)).toEqual(["reasoning", "assistant_message", "tool_call"]);
  expect(items[2]).toMatchObject({ id: "tool:c1", status: "running", detail: { type: "shell", command: "ls" } });
  expect(args.get("c1")).toEqual({ command: "ls" });
});

test("a tool result completes the call with what the tool printed", () => {
  const args = new Map<string, unknown>([["c1", { command: "ls" }]]);
  const [item] = messageItems(
    { role: "toolResult", timestamp: 10, toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a\nb" }], isError: false },
    args,
  );
  expect(item).toMatchObject({ id: "tool:c1", status: "completed", detail: { type: "shell", command: "ls", output: "a\nb" } });
});

test("a failed tool shows its error", () => {
  const [item] = toolItems("c2", "read", { path: "/x" }, { status: "done", result: { content: [{ type: "text", text: "ENOENT" }] }, isError: true });
  expect(item).toMatchObject({ status: "failed", error: "ENOENT", detail: { type: "read", filePath: "/x" } });
});

test("pi's tools map to Paseo's cards", () => {
  expect(toolDetail("edit", { path: "f", edits: [{ oldText: "a", newText: "b" }] }, { details: { diff: "-a\n+b" } })).toEqual({
    type: "edit",
    filePath: "f",
    oldString: "a",
    newString: "b",
    unifiedDiff: "-a\n+b",
  });
  expect(toolDetail("grep", { pattern: "x" })).toMatchObject({ type: "search", query: "x", toolName: "grep" });
  expect(toolDetail("subagent", { task: "t" }, { content: [{ type: "text", text: "done" }] })).toEqual({
    type: "unknown",
    input: { task: "t" },
    output: "done",
  });
});

test("rpiv-todo's list shows as a todo card, without deleted tasks", () => {
  const result = {
    details: {
      tasks: [
        { id: 1, subject: "Read", status: "completed" },
        { id: 2, subject: "Write", status: "in_progress", activeForm: "Writing" },
        { id: 3, subject: "Gone", status: "deleted" },
      ],
    },
  };
  expect(toolItems("t1", "todo", {}, { status: "running" })).toEqual([]);
  expect(toolItems("t1", "todo", {}, { status: "done", result, isError: false })).toEqual([
    {
      type: "todo",
      id: "todo:t1",
      items: [
        { id: "1", text: "Read", status: "completed", completed: true },
        { id: "2", text: "Write", status: "in_progress", completed: false, activeForm: "Writing" },
      ],
    },
  ]);
});

test("the user's own shell commands and shown extension messages appear", () => {
  const map = new Map();
  expect(messageItems({ role: "bashExecution", timestamp: 3, command: "ls", output: "a", exitCode: 0 }, map)[0]).toMatchObject({
    name: "bash",
    status: "completed",
    detail: { type: "shell", command: "ls", output: "a", exitCode: 0 },
  });
  expect(messageItems({ role: "custom", timestamp: 4, customType: "bg", content: "job done", display: true }, map)[0]).toMatchObject({
    detail: { type: "plain_text", label: "bg", text: "job done" },
  });
  expect(messageItems({ role: "custom", timestamp: 5, customType: "bg", content: "hidden", display: false }, map)).toEqual([]);
});
