/**
 * @blud/transport - the only thing adapters and the runtime share.
 *
 * Types and nothing else: no imports, no runtime code beyond this module's
 * own declarations. A transport package may depend on this and on nothing
 * else in the workspace, which is what keeps channel code out of the agent loop.
 */

export type ChannelId = string;

export type TransportKind = "chat-sdk" | "webhook" | "websocket" | "http" | "schedule";

export interface ChannelDefinition {
  id: ChannelId;
  label: string;
  transport: TransportKind;
  /** Enabled for new installs unless the operator turns it off. */
  defaultEnabled: boolean;
  /** Turned on but needs operator credentials before it can carry traffic. */
  setupRequired?: boolean;
  capabilities: string[];
}

/** One inbound message, normalised. Everything a transport knows is here. */
export interface InboundMessage {
  channel: ChannelId;
  /** Thread key: where a reply goes and how the session is bound. */
  externalId: string;
  /** Opaque platform handle the transport needs to answer. */
  replyTo: string;
  userId?: string;
  text: string;
  /** Raw platform payload, for transports that need it later (attachments, ids). */
  raw?: unknown;
}

/** What a transport can do: verify a request, parse it, send a reply. */
export interface Transport {
  readonly id: ChannelId;
  /** Throws when the request is not authentic. */
  verify(headers: Headers, rawBody: string, url: string): Promise<void>;
  parse(headers: Headers, rawBody: string): Promise<InboundMessage[]>;
  send(replyTo: string, text: string): Promise<void>;
  /** Optional immediate reply (platform handshakes such as Discord's PING). */
  handshake?(rawBody: string): Record<string, unknown> | undefined;
}

/** Kept for the older name used across the codebase. */
export type ChannelAdapter = Transport;

export class TransportError extends Error {}
