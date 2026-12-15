// The provider against a stand-in for pi's /rc socket.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { lineReader } from "./link";
import type { Hello, Request } from "./protocol";
import { createLiveProvider, persistenceOf } from "./provider";

const HELLO: Hello = {
  session: "s1",
  cwd: "/work",
  name: "fix the bug",
  busy: false,
  model: "deepseek/flash",
  thinking: "high",
  models: [{ id: "deepseek/flash", label: "Flash", reasoning: true, contextWindow: 1000, thinkingLevelMap: { xhigh: "max" } }],
  commands: [{ name: "todos", description: "Show the list" }],
  entries: [
    { type: "message", message: { role: "user", timestamp: 1, content: "hi" } },
    { type: "message", message: { role: "assistant", timestamp: 2, content: [{ type: "text", text: "hello" }] } },
  ],
};

let runtime: string;
let server: Server | undefined;
// The latest connection from the plugin, and all of them.
let pi: Socket | undefined;
const sockets = new Set<Socket>();
const connections: ProviderConnection[] = [];
let requests: Request[];
// How the stand-in answers a request, after sending any events.
let answer: (request: Request, socket: Socket) => unknown;
// Lines written with the hello reply, in the same chunk.
let afterHello: object[];

const event = (socket: Socket, event: object) => socket.write(`${JSON.stringify({ t: "event", event })}\n`);

function servePi(): Promise<void> {
  const path = join(runtime, "pi-rc", "s1.sock");
  server = createServer((socket) => {
    pi = socket;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader((line) => {
        const request = JSON.parse(line) as Request;
        requests.push(request);
        const data = request.t === "hello" ? HELLO : answer(request, socket);
        const extra = request.t === "hello" ? afterHello.map((event) => `${JSON.stringify({ t: "event", event })}\n`) : [];
        socket.write([`${JSON.stringify({ t: "reply", id: request.id, ok: true, data })}\n`, ...extra].join(""));
      }),
    );
  });
  return new Promise((resolve) => server!.listen(path, resolve));
}

function stopPi(): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}

beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "pi-live-"));
  mkdirSync(join(runtime, "pi-rc"));
  process.env.XDG_RUNTIME_DIR = runtime;
  requests = [];
  answer = () => undefined;
  afterHello = [];
});

afterEach(async () => {
  // Otherwise a session from this test rejoins the next one's pi.
  await Promise.all(connections.splice(0).map((c) => c.close()));
  await stopPi();
  server = undefined;
  rmSync(runtime, { recursive: true, force: true });
});

async function connect(): Promise<{ connection: ProviderConnection; events: ProviderEvent[] }> {
  const connection = await createLiveProvider().connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "prompt.steer", "session.configure", "session.list", "session.persistence", "session.revert.conversation"],
  });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((e) => events.push(e));
  return { connection, events };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

const open = (connection: ProviderConnection) =>
  connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "p1",
    config: { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true },
    persistence: persistenceOf("s1"),
    history: "replay",
  });

test("lists each pi with /rc on, as Paseo imports it", async () => {
  await servePi();
  const { connection, events } = await connect();
  await connection.send({ type: "sessions", requestId: "r" });
  await until(() => events.length > 0);
  expect(events[0]).toEqual({
    type: "sessions",
    requestId: "r",
    sessions: [
      {
        persistence: { version: 1, data: { session: "s1" } },
        cwd: "/work",
        title: "fix the bug",
        description: "Running in pi, with /rc on",
        updatedAt: expect.any(String),
      },
    ],
  });
  expect(requests).toEqual([{ t: "hello", id: 1, history: false }]);
});

test("opening replays the history before the session is ready", async () => {
  await servePi();
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  expect(events.map((e) => e.type)).toEqual(["session.opened", "session.config", "session.commands", "timeline.item", "timeline.item", "session.ready"]);
  const config = events.find((e) => e.type === "session.config");
  expect(config).toMatchObject({
    config: { model: "deepseek/flash", thinkingOption: "high", thinkingOptions: [{ id: "off" }, { id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
  });
  expect(events.find((e) => e.type === "session.commands")).toMatchObject({ commands: [{ name: "compact" }, { name: "todos" }] });
});

test("a prompt from Paseo runs as a turn, and pi's user message replaces Paseo's", async () => {
  await servePi();
  answer = (request, socket) => {
    if (request.t !== "prompt") return undefined;
    event(socket, { type: "agent_start" });
    setTimeout(() => {
      event(socket, { type: "message", message: { role: "user", timestamp: 5, content: [{ type: "text", text: "go" }] }, done: true });
      event(socket, { type: "agent_settled", aborted: false });
    }, 20);
    return "turn";
  };
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  events.length = 0;
  await connection.send({
    type: "session.prompt",
    sessionId: "p1",
    prompt: { clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "go" }] } },
  });
  await until(() => events.some((e) => e.type === "session.turn" && e.state === "completed"));
  const turn = events.find((e) => e.type === "session.turn");
  const turnId = turn?.type === "session.turn" ? turn.turnId : "";
  expect(events).toEqual([
    { type: "session.turn", sessionId: "p1", turnId, state: "started" },
    { type: "session.prompt_result", sessionId: "p1", clientMessageId: "m1", result: { type: "turn", turnId } },
    { type: "timeline.item", sessionId: "p1", item: { type: "user_message", id: "user:5", text: "go", revertToken: 5, clientMessageId: "m1" } },
    { type: "session.turn", sessionId: "p1", turnId, state: "completed" },
  ]);
  expect(requests.at(-1)).toMatchObject({ t: "prompt", content: [{ type: "text", text: "go" }], steer: false, command: false });
});

test("while pi runs, a prompt joins the running turn", async () => {
  await servePi();
  answer = (request) => (request.t === "prompt" ? "queued" : undefined);
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  event(pi!, { type: "agent_start" });
  await until(() => events.some((e) => e.type === "session.turn"));
  await connection.send({
    type: "session.prompt",
    sessionId: "p1",
    prompt: { clientMessageId: "m2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "also" }] } },
  });
  await until(() => events.some((e) => e.type === "session.prompt_result"));
  expect(events.find((e) => e.type === "session.prompt_result")).toMatchObject({ result: { type: "steer" } });
  expect(requests.at(-1)).toMatchObject({ t: "prompt", steer: true });
});

test("rewinding sends the prompt's timestamp", async () => {
  await servePi();
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  await connection.send({ type: "session.revert", requestId: "rw", sessionId: "p1", token: 1, scope: "conversation" });
  await until(() => events.some((e) => e.type === "request.completed"));
  expect(requests.at(-1)).toEqual({ t: "rewind", id: 2, timestamp: 1 });
});

test("when pi goes, the turn fails, a notice shows, and /rc again rejoins with only what is new", async () => {
  await servePi();
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  event(pi!, { type: "agent_start" });
  await until(() => events.some((e) => e.type === "session.turn"));
  events.length = 0;
  await stopPi();
  await until(() => events.some((e) => e.type === "session.notice"));
  expect(events[0]).toMatchObject({ type: "session.turn", state: "failed", error: { message: "pi disconnected" } });
  expect(events[1]).toMatchObject({ type: "session.notice", notice: { id: "link", title: "pi is not connected" } });

  const prompt = { clientMessageId: "m3", delivery: "auto" as const, input: { type: "message" as const, content: [{ type: "text" as const, text: "x" }] } };
  await connection.send({ type: "session.prompt", sessionId: "p1", prompt });
  await until(() => events.some((e) => e.type === "session.prompt_result"));
  expect(events.at(-1)).toMatchObject({ result: { type: "failed", error: { message: expect.stringContaining("/rc") } } });

  HELLO.entries!.push({ type: "message", message: { role: "user", timestamp: 3, content: "more" } });
  events.length = 0;
  await servePi();
  await until(() => events.some((e) => e.type === "session.notice" && e.notice.dismissed));
  const items = events.flatMap((e) => (e.type === "timeline.item" ? [e.item.id] : []));
  expect(items).toEqual(["user:3"]);
  HELLO.entries!.pop();
});

test("opening a session not from /rc fails", async () => {
  const { connection, events } = await connect();
  await connection.send({
    type: "session.open",
    requestId: "o",
    sessionId: "p2",
    config: { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await until(() => events.length > 0);
  expect(events[0]).toMatchObject({ type: "request.failed", error: { message: expect.stringContaining("/rc") } });
});

test("events sent with the history wait until the session is ready", async () => {
  await servePi();
  afterHello = [{ type: "agent_start" }, { type: "message", message: { role: "user", timestamp: 4, content: "next" }, done: true }];
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "timeline.item" && e.item.id === "user:4"));
  expect(events.map((e) => (e.type === "timeline.item" ? e.item.id : e.type))).toEqual([
    "session.opened",
    "session.config",
    "session.commands",
    "user:1",
    "assistant:2:0",
    "session.ready",
    "session.turn",
    "user:4",
  ]);
});

test("closing a session during a turn sends nothing more for it", async () => {
  await servePi();
  const { connection, events } = await connect();
  await open(connection);
  await until(() => events.some((e) => e.type === "session.ready"));
  event(pi!, { type: "agent_start" });
  await until(() => events.some((e) => e.type === "session.turn"));
  await connection.send({ type: "session.close", requestId: "c", sessionId: "p1" });
  await until(() => events.some((e) => e.type === "request.completed"));
  const count = events.length;
  await Bun.sleep(100);
  expect(events.slice(count)).toEqual([]);
  expect(events.at(-1)).toEqual({ type: "request.completed", requestId: "c" });
});

test("an open that a close overtakes still settles", async () => {
  await servePi();
  const { connection, events } = await connect();
  await open(connection);
  await connection.send({ type: "session.close", requestId: "c", sessionId: "p1" });
  await until(() => events.some((e) => e.type === "request.failed"));
  expect(events.find((e) => e.type === "request.failed")).toMatchObject({ requestId: "open", error: { message: "Closed while opening" } });
  expect(events.some((e) => e.type === "session.ready")).toBe(false);
});
