import type { InboundMessage } from "@blud/transport";

/** Slack payload shapes we actually read. */
export interface SlackEnvelope {
  type?: string;
  challenge?: string;
  event_id?: string;
  team_id?: string;
  event?: {
    type?: string;
    subtype?: string;
    bot_id?: string;
    user?: string;
    text?: string;
    channel?: string;
    channel_type?: string;
    ts?: string;
    thread_ts?: string;
  };
}

export interface SlackNormaliseOptions {
  /** Our own bot user id: anything it authored is ignored so the bot cannot answer itself. */
  botUserId?: string;
}

const HANDLED = new Set(["app_mention", "message"]);

/**
 * One place where a Slack event becomes an InboundMessage, shared by the
 * Events API adapter and the Socket Mode adapter so both behave the same:
 * app_mention, and message.im only. Bots and message subtypes are dropped.
 */
export function normaliseSlackEvent(envelope: SlackEnvelope, options: SlackNormaliseOptions = {}): InboundMessage[] {
  const event = envelope.event;
  if (!event || !event.type || !HANDLED.has(event.type)) return [];
  if (event.bot_id) return [];
  if (event.subtype) return []; // edits, joins, bot_message, file shares: not a turn
  if (options.botUserId && event.user === options.botUserId) return [];
  if (event.type === "message" && event.channel_type !== "im") return [];
  const text = typeof event.text === "string" ? event.text.trim() : "";
  if (text.length === 0) return [];
  if (!event.channel) return [];

  return [
    {
      channel: "slack",
      externalId: event.channel,
      replyTo: event.thread_ts ?? event.channel,
      userId: event.user,
      text,
      raw: envelope
    }
  ];
}

/** Slack's timestamp: seconds, and a signature older than the window is a replay. */
export const REPLAY_WINDOW_SECONDS = 300;
