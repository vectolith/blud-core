export type ChannelId =
  | "slack"
  | "google-chat"
  | "discord"
  | "ms-teams"
  | "web-chat"
  | "whatsapp"
  | "api"
  | "twilio"
  | "imessage"
  | "cron"
  | "linear";

export type ChannelTransport = "chat-sdk" | "webhook" | "websocket" | "http" | "schedule";

export interface ChannelDefinition {
  id: ChannelId;
  label: string;
  transport: ChannelTransport;
  /** Enabled for new installs unless the operator turns it off. */
  defaultEnabled: boolean;
  /** Turned on but needs operator credentials before it can carry traffic. */
  setupRequired?: boolean;
  capabilities: string[];
}

export interface InboundMessage {
  channel: ChannelId;
  /** Thread key: where a reply goes and how the session is bound. */
  externalId: string;
  replyTo: string;
  userId?: string;
  text: string;
}

export interface ChannelAdapter {
  id: ChannelId;
  /** Throws when the request is not authentic. */
  verify(headers: Headers, rawBody: string, url: string): Promise<void>;
  parse(headers: Headers, rawBody: string): Promise<InboundMessage[]>;
  send(replyTo: string, text: string): Promise<void>;
  /** Optional immediate reply (platform handshakes like Discord's PING). */
  handshake?(rawBody: string): Record<string, unknown> | undefined;
}

export class ChannelConfigError extends Error {}
