import type { InboundMessage, Transport } from "@blud/transport";
import { createHmac, timingSafeEqual } from "node:crypto";
import { normaliseSlackEvent, REPLAY_WINDOW_SECONDS, type SlackEnvelope } from "./slack-shared.js";

/**
 * Slack Events API adapter: POST /api/slack/events.
 *
 * verify() does the signing-secret check with a replay window, parse() returns
 * the normalised message and answers url_verification inline via handshake().
 * The runtime acks 200 immediately and processes afterwards; retries are safe
 * because event_id is deduped here.
 */
export interface SlackEventsOptions {
  botToken: string;
  signingSecret: string;
  botUserId?: string;
  apiBase?: string;
  /** Injectable for tests. */
  now?: () => number;
  post?: (replyTo: string, text: string) => Promise<void>;
}

export class SlackEventsTransport implements Transport {
  readonly id = "slack";
  private readonly opts: SlackEventsOptions;
  private readonly seen = new Set<string>();

  constructor(options: SlackEventsOptions) {
    if (!options.botToken) throw new Error("slack events transport needs SLACK_BOT_TOKEN");
    if (!options.signingSecret) throw new Error("slack events transport needs SLACK_SIGNING_SECRET");
    this.opts = options;
  }

  async verify(headers: Headers, rawBody: string, _url: string): Promise<void> {
    const timestamp = headers.get("x-slack-request-timestamp");
    const signature = headers.get("x-slack-signature");
    if (!timestamp || !signature) throw new Error("slack: missing signature headers");

    const now = this.opts.now ? this.opts.now() : Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(timestamp)) > REPLAY_WINDOW_SECONDS) {
      throw new Error("slack: timestamp outside the " + REPLAY_WINDOW_SECONDS + "s replay window");
    }

    const expected = "v0=" + createHmac("sha256", this.opts.signingSecret).update("v0:" + timestamp + ":" + rawBody).digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(signature, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("slack: bad signature");
  }

  handshake(rawBody: string): Record<string, unknown> | undefined {
    const payload = JSON.parse(rawBody) as SlackEnvelope;
    if (payload.type === "url_verification") return { challenge: payload.challenge };
    return undefined;
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const envelope = JSON.parse(rawBody) as SlackEnvelope;
    if (envelope.type !== "event_callback") return [];
    return this.accept(envelope);
  }

  /** Socket Mode hands us the same event_callback payload; dedupe is shared. */
  accept(envelope: SlackEnvelope): InboundMessage[] {
    const eventId = envelope.event_id;
    if (eventId) {
      if (this.seen.has(eventId)) return [];
      this.seen.add(eventId);
      if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value as string);
    }
    return normaliseSlackEvent(envelope, { botUserId: this.opts.botUserId });
  }

  async send(replyTo: string, text: string): Promise<void> {
    if (this.opts.post) return this.opts.post(replyTo, text);
    const base = (this.opts.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    const response = await fetch(base + "/chat.postMessage", {
      method: "POST",
      headers: { authorization: "Bearer " + this.opts.botToken, "content-type": "application/json" },
      body: JSON.stringify({ channel: replyTo, text })
    });
    const body = (await response.json()) as { ok?: boolean; error?: string };
    if (!response.ok || body.ok === false) throw new Error("slack send failed: " + (body.error ?? response.status));
  }
}
