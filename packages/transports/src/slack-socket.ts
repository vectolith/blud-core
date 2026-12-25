import type { InboundMessage, Transport } from "@blud/transport";
import { SlackEventsTransport, type SlackEventsOptions } from "./slack-events.js";
import type { SlackEnvelope } from "./slack-shared.js";

/**
 * Socket Mode adapter: no public URL. apps.connections.open gives a WSS URL,
 * every envelope is acked within 3 seconds, then handed to the same handler
 * contract the Events API adapter uses. Reconnects with backoff.
 */
export interface SlackSocketOptions extends SlackEventsOptions {
  appToken: string;
  log?: (line: string) => void;
  reconnectBaseMs?: number;
}

type SocketLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
};

export class SlackSocketTransport implements Transport {
  readonly id = "slack";
  private readonly events: SlackEventsTransport;
  private readonly opts: SlackSocketOptions;
  private readonly queue: InboundMessage[] = [];
  private socket?: SocketLike;
  private stopped = false;
  private attempt = 0;

  constructor(options: SlackSocketOptions) {
    if (!options.appToken) throw new Error("socket mode needs SLACK_APP_TOKEN");
    this.opts = options;
    this.events = new SlackEventsTransport(options);
  }

  async verify(): Promise<void> {
    /* socket mode has no inbound HTTP request to verify */
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const envelope = JSON.parse(rawBody) as SlackEnvelope;
    return this.events.accept(envelope);
  }

  send(replyTo: string, text: string): Promise<void> {
    return this.events.send(replyTo, text);
  }

  /** Messages decoded from envelopes, drained by the runtime's socket loop. */
  drain(): InboundMessage[] {
    return this.queue.splice(0, this.queue.length);
  }

  async open(): Promise<void> {
    const base = (this.opts.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    const response = await fetch(base + "/apps.connections.open", {
      method: "POST",
      headers: { authorization: "Bearer " + this.opts.appToken, "content-type": "application/x-www-form-urlencoded" }
    });
    const body = (await response.json()) as { ok?: boolean; url?: string; error?: string };
    if (!body.ok || !body.url) throw new Error("apps.connections.open failed: " + (body.error ?? response.status));
    this.connect(body.url);
  }

  private connect(url: string): void {
    const WebSocketCtor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
    if (!WebSocketCtor) throw new Error("node 22 provides global WebSocket; none found");
    const socket = new WebSocketCtor(url);
    this.socket = socket;

    socket.addEventListener("message", (event) => {
      void this.onFrame(String(event.data ?? ""));
    });
    socket.addEventListener("open", () => {
      this.attempt = 0;
      this.opts.log?.("slack socket open");
    });
    socket.addEventListener("close", () => {
      if (this.stopped) return;
      const base = this.opts.reconnectBaseMs ?? 1000;
      const delay = Math.min(base * 2 ** this.attempt++, 30_000);
      this.opts.log?.("slack socket closed, reconnecting in " + delay + "ms");
      setTimeout(() => {
        void this.open().catch((error: Error) => this.opts.log?.("slack reconnect failed: " + error.message));
      }, delay).unref?.();
    });
  }

  private async onFrame(raw: string): Promise<void> {
    let frame: { envelope_id?: string; type?: string; payload?: SlackEnvelope };
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }

    // Ack first, inside the 3s budget, before any work.
    if (frame.envelope_id && this.socket) {
      this.socket.send(JSON.stringify({ envelope_id: frame.envelope_id }));
    }

    if (frame.type === "hello") return;
    const payload = frame.payload;
    if (!payload || payload.type !== "event_callback") return;
    this.queue.push(...this.events.accept(payload));
  }

  close(): void {
    this.stopped = true;
    this.socket?.close();
  }
}
