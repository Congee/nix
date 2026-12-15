// A provider whose sessions are pi processes already running in a terminal, joined after /rc.
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConfigChanges,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderModel,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderThinkingOption,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { Link } from "./link";
import { SESSION_ID, socketDir, type Config, type Delivery, type Entry, type Hello, type ModelInfo, type PiContent, type PiEvent } from "./protocol";
import { messageItems, messageText, toolItems } from "./timeline";

const CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.configure",
  "session.list",
  "session.persistence",
  "session.revert.conversation",
] as const;

const NOT_CONNECTED = "pi is not connected. Type /rc in pi on this machine.";
const MODES = [{ id: "default", label: "Default" }];
const LEVELS = [
  ["off", "Off"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "XHigh"],
  ["max", "Max"],
] as const;

export function createLiveProvider(): ProviderRegistration {
  return {
    id: "pi-live",
    label: "Pi (live)",
    description: "The pi running in a terminal on this machine, after /rc there",
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return new Connection(negotiateProviderCapabilities(request.capabilities, CAPABILITIES));
    },
  };
}

// The extension writes the same JSON for `paseo import`; Paseo matches agents by it.
export const persistenceOf = (session: string): ProviderPersistence => ({ version: 1, data: { session } });

function sessionOf(persistence: ProviderPersistence | undefined): string | undefined {
  const session = (persistence?.data as { session?: unknown } | null | undefined)?.session;
  return typeof session === "string" && SESSION_ID.test(session) ? session : undefined;
}

const socketPath = (session: string) => join(socketDir(), `${session}.sock`);
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What each pi with /rc on says about itself. */
async function livePis(): Promise<Hello[]> {
  let names: string[];
  try {
    names = await readdir(socketDir());
  } catch {
    return [];
  }
  const hellos = await Promise.all(
    names
      .filter((name) => name.endsWith(".sock"))
      .map(async (name) => {
        try {
          const link = await Link.connect(join(socketDir(), name), () => {}, () => {}, 1000);
          try {
            return await link.request<Hello>({ t: "hello", history: false }, 3000);
          } finally {
            link.close();
          }
        } catch {
          return undefined;
        }
      }),
  );
  return hellos.filter((hello): hello is Hello => hello !== undefined);
}

// As Paseo's pi provider offers them: xhigh and max only where the model maps them.
export function thinkingOptions(model: ModelInfo | undefined): ProviderThinkingOption[] {
  if (!model?.reasoning) return [];
  return LEVELS.filter(([id]) => {
    const mapped = model.thinkingLevelMap?.[id];
    return mapped !== null && ((id !== "xhigh" && id !== "max") || mapped !== undefined);
  }).map(([id, label]) => ({ id, label }));
}

const toModel = (model: ModelInfo): ProviderModel => ({
  id: model.id,
  label: model.label,
  description: model.id,
  contextWindowMaxTokens: model.contextWindow,
  thinkingOptions: thinkingOptions(model),
});

export function toPiContent(content: readonly ProviderContent[]): PiContent[] {
  return content.flatMap((part): PiContent[] => {
    switch (part.type) {
      case "text":
        return [{ type: "text", text: part.text }];
      case "image":
        return [{ type: "image", data: part.data, mimeType: part.mimeType }];
      case "uploaded_file":
        return [{ type: "text", text: `Attached file: ${part.path}` }];
      case "github_pr":
      case "github_issue":
      case "forge_change_request":
      case "forge_issue":
        return [{ type: "text", text: [`${part.title} (${part.url})`, part.body].filter(Boolean).join("\n") }];
      default:
        return [];
    }
  });
}

type Replay = "all" | "new" | "none";
// `release` hands on the events held since the hello reply, once the history is out.
type Joined = { link: Link; hello: Hello; release(): void };

/** One Paseo session joined to one pi. It outlives the socket and rejoins when /rc comes back. */
class Live {
  private link?: Link;
  private turnId: string | null = null;
  private args = new Map<string, unknown>();
  // Compactions already shown, live or replayed.
  private compactions = new Set<string>();
  // Prompts sent from Paseo, to match pi's user messages to Paseo's.
  private sent: { clientMessageId: string; text: string }[] = [];
  private models: ModelInfo[] = [];
  private config: Config;
  private notices = new Map<string, string>();
  private lastTimestamp = -Infinity;
  private retry?: NodeJS.Timeout;
  private closed = false;

  constructor(
    readonly id: string,
    readonly session: string,
    private emit: (event: ProviderEvent) => void,
    config: Config,
  ) {
    this.config = config;
  }

  /** Undefined when this pi is not serving /rc. */
  async connect(): Promise<Joined | undefined> {
    let link: Link | undefined;
    // Events can arrive with the reply, before the history is published.
    let held: PiEvent[] | undefined = [];
    const onEvent = (event: PiEvent) => (held ? held.push(event) : this.onEvent(event));
    const release = () => {
      const events = held ?? [];
      held = undefined;
      events.forEach((event) => this.onEvent(event));
    };
    try {
      link = await Link.connect(socketPath(this.session), onEvent, () => this.onDrop(link!));
      return { link, hello: await link.request<Hello>({ t: "hello", history: true }), release };
    } catch {
      link?.close();
      return undefined;
    }
  }

  /** Run right after `connect`; then `release` the events held meanwhile. */
  join({ link, hello }: Joined, replay: Replay): void {
    if (this.closed) return link.close();
    this.link = link;
    this.models = hello.models;
    this.config = { model: hello.model, thinking: hello.thinking };
    this.publishConfig();
    const commands = hello.commands.some((c) => c.name === "compact")
      ? hello.commands
      : [{ name: "compact", description: "Compact the context" }, ...hello.commands];
    this.emit({ type: "session.commands", sessionId: this.id, commands });
    this.replay(hello.entries ?? [], replay);
    this.dismiss("link");
    if (hello.busy && !this.turnId) this.startTurn();
  }

  disconnected(): void {
    this.notice("link", "pi is not connected", "Type /rc in pi on this machine to reconnect.");
    this.scheduleRetry();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    const link = this.link;
    this.link = undefined;
    link?.close();
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    const result = (result: Extract<ProviderEvent, { type: "session.prompt_result" }>["result"]) =>
      this.emit({ type: "session.prompt_result", sessionId: this.id, clientMessageId: prompt.clientMessageId, result });
    const link = this.link;
    if (!link) return result({ type: "failed", error: { message: NOT_CONNECTED } });
    const command = prompt.input.type === "command";
    const content: PiContent[] =
      prompt.input.type === "command"
        ? [{ type: "text", text: `/${prompt.input.name} ${prompt.input.arguments}`.trim() }]
        : toPiContent(prompt.input.content);
    const sent = { clientMessageId: prompt.clientMessageId, text: messageText(content) };
    if (!command) this.sent = [...this.sent.slice(-19), sent];
    let delivery: Delivery;
    try {
      delivery = await link.request<Delivery>({ t: "prompt", content, steer: prompt.delivery === "steer", command });
    } catch (error) {
      this.sent = this.sent.filter((s) => s !== sent);
      return result({ type: "failed", error: { message: errorMessage(error) } });
    }
    // pi sends agent_start before its reply, so a run it started has its turn already.
    if (delivery === "turn") {
      if (!this.turnId) this.startTurn();
      result({ type: "turn", turnId: this.turnId! });
    }
    else if (delivery === "queued" && this.turnId) result({ type: "steer", turnId: this.turnId });
    else result({ type: "completed" });
  }

  async interrupt(): Promise<void> {
    await this.requireLink().request({ t: "abort" });
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    const link = this.requireLink();
    if (changes.providerOptions && Object.keys(changes.providerOptions).length > 0) throw new Error("Pi (live) has no options");
    if (changes.model) this.config = await link.request<Config>({ t: "model", model: changes.model });
    if (changes.thinkingOption) this.config = await link.request<Config>({ t: "thinking", level: changes.thinkingOption });
    this.publishConfig();
  }

  async rewind(token: unknown): Promise<void> {
    if (typeof token !== "number") throw new Error("Not a pi prompt");
    await this.requireLink().request({ t: "rewind", timestamp: token });
  }

  private requireLink(): Link {
    if (!this.link) throw new Error(NOT_CONNECTED);
    return this.link;
  }

  private onDrop(link: Link): void {
    if (this.closed || this.link !== link) return;
    this.link = undefined;
    this.endTurn("failed", "pi disconnected");
    this.disconnected();
  }

  // Polls for the socket: cheap, and a new pi process makes a new socket file.
  private scheduleRetry(): void {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(async () => {
      this.retry = undefined;
      if (this.closed || this.link) return;
      const joined = await this.connect();
      if (!joined) return this.scheduleRetry();
      this.join(joined, "new");
      joined.release();
    }, 2000);
    this.retry.unref();
  }

  // "new" adds only what happened since this session last saw pi.
  private replay(entries: Entry[], replay: Replay): void {
    for (const entry of entries) {
      if (entry.type === "compaction") {
        if (replay === "all" || (replay === "new" && !this.compactions.has(entry.id))) {
          this.timeline({ type: "compaction", id: `compaction:${entry.id}`, status: "completed", preTokens: entry.tokensBefore });
        }
        this.compactions.add(entry.id);
        continue;
      }
      // Mapped even when not shown, to keep tool arguments for later results.
      const items = messageItems(entry.message, this.args);
      if (replay === "all" || (replay === "new" && entry.message.timestamp > this.lastTimestamp)) items.forEach((item) => this.timeline(item));
      this.lastTimestamp = Math.max(this.lastTimestamp, entry.message.timestamp);
    }
  }

  private onEvent(event: PiEvent): void {
    switch (event.type) {
      case "agent_start":
        if (!this.turnId) this.startTurn();
        return;
      case "agent_settled":
        return this.endTurn(event.aborted ? "canceled" : "completed");
      case "message":
        for (const item of messageItems(event.message, this.args)) {
          if (item.type === "user_message") {
            const sent = this.sent.find((s) => s.text === item.text);
            if (sent) {
              item.clientMessageId = sent.clientMessageId;
              this.sent = this.sent.filter((s) => s !== sent);
            }
          }
          this.timeline(item);
        }
        if (event.done) this.lastTimestamp = Math.max(this.lastTimestamp, event.message.timestamp);
        return;
      case "tool": {
        if (event.args !== undefined) this.args.set(event.toolCallId, event.args);
        const state = event.done
          ? { status: "done" as const, result: event.result, isError: Boolean(event.isError) }
          : { status: "running" as const, result: event.result };
        toolItems(event.toolCallId, event.toolName, this.args.get(event.toolCallId), state).forEach((item) => this.timeline(item));
        return;
      }
      case "compaction":
        if (event.entryId) this.compactions.add(event.entryId);
        this.timeline({
          type: "compaction",
          id: `compaction:live:${event.key}`,
          status: event.done ? "completed" : "loading",
          trigger: event.reason === "manual" ? "manual" : "auto",
          ...(event.tokensBefore ? { preTokens: event.tokensBefore } : {}),
        });
        if (event.error) this.timeline({ type: "error", id: `compaction:live:${event.key}:error`, message: event.error });
        return;
      case "config":
        this.config = { model: event.model, thinking: event.thinking };
        return this.publishConfig();
      case "waiting":
        return this.notice("waiting", "pi is waiting for an answer in the terminal", event.title);
      case "waiting_end":
        return this.dismiss("waiting");
      case "tree":
        return this.timeline({
          type: "notification",
          id: `tree:${Date.now()}`,
          level: "info",
          // Paseo keeps the rows it has, so they stay as they were.
          message: "In the terminal, pi went to another branch of this conversation. What is above is from the old one.",
        });
    }
  }

  private startTurn(): void {
    this.turnId = randomUUID();
    this.emit({ type: "session.turn", sessionId: this.id, turnId: this.turnId, state: "started" });
  }

  private endTurn(state: "completed" | "canceled" | "failed", message?: string): void {
    if (!this.turnId) return;
    const turnId = this.turnId;
    this.turnId = null;
    this.emit({ type: "session.turn", sessionId: this.id, turnId, state, ...(message ? { error: { message } } : {}) });
  }

  private timeline(item: ProviderTimelineItem): void {
    this.emit({ type: "timeline.item", sessionId: this.id, item });
  }

  private notice(id: string, title: string, description?: string): void {
    this.notices.set(id, title);
    this.emit({ type: "session.notice", sessionId: this.id, notice: { id, severity: "warning", title, ...(description ? { description } : {}) } });
  }

  private dismiss(id: string): void {
    const title = this.notices.get(id);
    if (title === undefined) return;
    this.notices.delete(id);
    this.emit({ type: "session.notice", sessionId: this.id, notice: { id, severity: "warning", title, dismissed: true } });
  }

  private publishConfig(): void {
    const model = this.models.find((m) => m.id === this.config.model);
    this.emit({
      type: "session.config",
      sessionId: this.id,
      config: {
        model: this.config.model,
        mode: "default",
        thinkingOption: model?.reasoning ? this.config.thinking : undefined,
        models: this.models.map(toModel),
        modes: MODES,
        thinkingOptions: thinkingOptions(model),
        controls: [],
        providerOptions: {},
      },
    });
  }
}

class Connection implements ProviderConnection {
  readonly version = 1;
  private listeners = new Set<(event: ProviderEvent) => void>();
  private sessions = new Map<string, Live>();
  private closed = false;

  constructor(readonly capabilities: readonly string[]) {}

  async send(input: ProviderInput): Promise<void> {
    if (this.closed) throw new Error("Provider connection is closed");
    requireProviderCapabilities(this.capabilities, input);
    if (input.type === "session.open") {
      if (this.sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
    } else if ("sessionId" in input && !this.sessions.has(input.sessionId)) {
      throw new Error(`Unknown session: ${input.sessionId}`);
    }
    void this.dispatch(input).catch((error) => {
      const message = errorMessage(error);
      if (input.type === "session.prompt") {
        this.emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message } },
        });
      } else if ("requestId" in input) {
        this.emit({ type: "request.failed", requestId: input.requestId, error: { message } });
      }
    });
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.listeners.clear();
  }

  private emit = (event: ProviderEvent): void => {
    if (this.closed) return;
    for (const listener of this.listeners) listener(event);
  };

  private async dispatch(input: ProviderInput): Promise<void> {
    const done = (requestId: string) => this.emit({ type: "request.completed", requestId });
    switch (input.type) {
      case "catalog": {
        const [pi] = await livePis();
        return this.emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: { models: pi?.models.map(toModel) ?? [], modes: MODES, defaultModel: pi?.model, defaultMode: "default" },
        });
      }
      case "sessions": {
        const pis = (await livePis()).filter((pi) => !input.cwd || pi.cwd === input.cwd);
        return this.emit({
          type: "sessions",
          requestId: input.requestId,
          sessions: pis.slice(0, input.limit).map((pi) => ({
            persistence: persistenceOf(pi.session),
            cwd: pi.cwd,
            title: pi.name,
            description: "Running in pi, with /rc on",
            updatedAt: new Date().toISOString(),
          })),
        });
      }
      case "session.open":
        return this.open(input);
      case "session.prompt":
        return this.sessions.get(input.sessionId)!.prompt(input.prompt);
      case "session.interrupt":
        await this.sessions.get(input.sessionId)!.interrupt();
        return done(input.requestId);
      case "session.configure":
        await this.sessions.get(input.sessionId)!.configure(input.changes);
        return done(input.requestId);
      case "session.revert":
        await this.sessions.get(input.sessionId)!.rewind(input.token);
        return done(input.requestId);
      case "session.close":
        this.sessions.get(input.sessionId)?.close();
        this.sessions.delete(input.sessionId);
        this.emit({ type: "session.closed", sessionId: input.sessionId });
        return done(input.requestId);
      default:
        throw new Error(`Pi (live) does not handle ${input.type}`);
    }
  }

  private async open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    const session = sessionOf(input.persistence);
    if (!session || !input.persistence) throw new Error("Pi (live) only joins a pi already running: type /rc in pi.");
    const live = new Live(input.sessionId, session, this.emit, { model: input.config.model, thinking: input.config.thinkingOption ?? "off" });
    this.sessions.set(input.sessionId, live);
    const joined = await live.connect();
    if (this.sessions.get(input.sessionId) !== live) {
      joined?.link.close();
      throw new Error("Closed while opening");
    }
    // pi's events wait in `joined` until the history is out.
    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: this.capabilities,
      restoration: "core",
      persistence: input.persistence,
      cwd: joined?.hello.cwd ?? input.config.cwd,
      title: joined?.hello.name ?? input.config.title,
    });
    if (joined) live.join(joined, input.history === "replay" ? "all" : "none");
    else live.disconnected();
    this.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    joined?.release();
  }
}
