import type { InboundMessage, Transport } from "@blud/transport";

/**
 * Local dev transport: POST {"text": "..."} and get the reply back in the
 * response. No credentials, no platform, no network - it exists so the loop
 * can be exercised end to end in a test.
 */
export interface DevHttpOptions {
  apiKey?: string;
  onSend?: (replyTo: string, text: string) => void;
}

export class DevHttpTransport implements Transport {
  readonly id = "dev";
  readonly outbox: Array<{ replyTo: string; text: string }> = [];
  private readonly apiKey?: string;
  private readonly onSend?: (replyTo: string, text: string) => void;

  constructor(options: DevHttpOptions = {}) {
    if (options.apiKey) this.apiKey = options.apiKey;
    if (options.onSend) this.onSend = options.onSend;
  }

  async verify(headers: Headers, _rawBody: string, _url: string): Promise<void> {
    if (!this.apiKey) return;
    if (headers.get("x-blud-key") !== this.apiKey) throw new Error("dev: bad api key");
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    let body: { text?: unknown; threadId?: unknown };
    try {
      body = JSON.parse(rawBody) as { text?: unknown; threadId?: unknown };
    } catch {
      throw new Error("dev: body must be JSON");
    }
    if (typeof body.text !== "string" || body.text.trim().length === 0) return [];
    const threadId = typeof body.threadId === "string" && body.threadId.length > 0 ? body.threadId : "dev-thread";
    return [{ channel: this.id, externalId: threadId, replyTo: threadId, text: body.text, raw: body }];
  }

  async send(replyTo: string, text: string): Promise<void> {
    this.outbox.push({ replyTo, text });
    this.onSend?.(replyTo, text);
  }

  /** Most recent reply, for tests and the dev CLI. */
  lastReply(): string | undefined {
    return this.outbox.at(-1)?.text;
  }
}
