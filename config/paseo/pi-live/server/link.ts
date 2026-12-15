// A connection to one pi's /rc socket: requests with replies, and the events pi sends.
import { createConnection, type Socket } from "node:net";
import type { Message, PiEvent, Request } from "./protocol";

type Body = Request extends infer R ? (R extends Request ? Omit<R, "id"> : never) : never;
type Waiter = { resolve(data: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };

/** Calls `onLine` with each complete line, without rescanning a long one as it arrives. */
export function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let parts: string[] = [];
  return (chunk) => {
    let start = 0;
    for (let nl = chunk.indexOf("\n"); nl >= 0; nl = chunk.indexOf("\n", start)) {
      parts.push(chunk.slice(start, nl));
      const line = parts.join("");
      parts = [];
      start = nl + 1;
      if (line) onLine(line);
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  };
}

export class Link {
  private next = 1;
  private waiting = new Map<number, Waiter>();

  private constructor(private socket: Socket) {}

  /** `onClose` runs once the link, having connected, goes away. */
  static connect(path: string, onEvent: (event: PiEvent) => void, onClose: () => void, timeoutMs = 5000): Promise<Link> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      const link = new Link(socket);
      let connected = false;
      const timer = setTimeout(() => socket.destroy(new Error("pi did not answer")), timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        connected = true;
        clearTimeout(timer);
        resolve(link);
      });
      socket.on(
        "data",
        lineReader((line) => {
          let message: Message;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (message.t === "event") onEvent(message.event);
          else if (message.t === "reply") link.settle(message);
        }),
      );
      socket.on("error", (error) => {
        if (!connected) reject(error);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        link.failAll(new Error("pi disconnected"));
        if (connected) onClose();
      });
    });
  }

  request<T = unknown>(body: Body, timeoutMs = 30_000): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("pi did not reply"));
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      this.socket.write(`${JSON.stringify({ ...body, id })}\n`);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private settle(message: Extract<Message, { t: "reply" }>): void {
    const waiter = this.waiting.get(message.id);
    if (!waiter) return;
    this.waiting.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.ok) waiter.resolve(message.data);
    else waiter.reject(new Error(message.error));
  }

  private failAll(error: Error): void {
    for (const waiter of this.waiting.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiting.clear();
  }
}
