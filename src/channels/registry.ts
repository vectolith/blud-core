import type { Store } from "../core/store.js";
import type { ChannelDefinition, ChannelId } from "./types.js";

export const CHANNELS: ChannelDefinition[] = [
  {
    id: "slack",
    label: "Slack",
    transport: "chat-sdk",
    defaultEnabled: true,
    capabilities: ["messages", "threads", "slash-commands", "socket-mode"]
  },
  {
    id: "google-chat",
    label: "Google Chat",
    transport: "chat-sdk",
    defaultEnabled: true,
    capabilities: ["messages", "spaces", "cards"]
  },
  {
    id: "discord",
    label: "Discord",
    transport: "chat-sdk",
    defaultEnabled: true,
    capabilities: ["messages", "threads", "slash-commands", "gateway"]
  },
  {
    id: "ms-teams",
    label: "Microsoft Teams",
    transport: "chat-sdk",
    defaultEnabled: true,
    capabilities: ["messages", "adaptive-cards", "channels"]
  },
  {
    id: "web-chat",
    label: "Web Chat",
    transport: "websocket",
    defaultEnabled: true,
    capabilities: ["sse", "sessions", "attachments"]
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    transport: "webhook",
    defaultEnabled: true,
    capabilities: ["messages", "media", "templates"]
  },
  {
    id: "api",
    label: "API",
    transport: "http",
    defaultEnabled: true,
    setupRequired: true,
    capabilities: ["rest", "sse-stream", "bearer-auth"]
  },
  {
    id: "twilio",
    label: "Twilio",
    transport: "webhook",
    defaultEnabled: true,
    setupRequired: true,
    capabilities: ["sms", "mms", "twiml"]
  },
  {
    id: "imessage",
    label: "iMessage",
    transport: "webhook",
    defaultEnabled: true,
    capabilities: ["messages", "status-callbacks", "sendblue"]
  },
  {
    id: "cron",
    label: "Cron",
    transport: "schedule",
    defaultEnabled: false,
    capabilities: ["cron-expressions", "recurring-turns"]
  },
  {
    id: "linear",
    label: "Linear",
    transport: "webhook",
    defaultEnabled: false,
    capabilities: ["issue-events", "comments"]
  }
];

export interface ChannelState {
  id: string;
  enabled: boolean;
  updatedAt: string;
}

export const CHANNEL_STATE_TABLE = "channels";

/** Enabled flags live in the store so the console can toggle them. */
export class ChannelRegistry {
  private readonly store: Store;
  private readonly definitions = new Map<ChannelId, ChannelDefinition>();

  constructor(store: Store) {
    this.store = store;
    for (const definition of CHANNELS) this.definitions.set(definition.id, definition);
  }

  async list(): Promise<(ChannelDefinition & { enabled: boolean })[]> {
    const states = await this.store.list<ChannelState>(CHANNEL_STATE_TABLE);
    const byId = new Map(states.map((state) => [state.id, state.enabled]));
    return CHANNELS.map((definition) => ({
      ...definition,
      enabled: byId.get(definition.id) ?? definition.defaultEnabled
    }));
  }

  async setEnabled(id: string, enabled: boolean): Promise<ChannelDefinition> {
    const definition = this.definitions.get(id as ChannelId);
    if (!definition) throw new Error("unknown channel: " + id);
    await this.store.put<ChannelState>(CHANNEL_STATE_TABLE, {
      id,
      enabled,
      updatedAt: new Date().toISOString()
    });
    return definition;
  }

  async isEnabled(id: string): Promise<boolean> {
    const state = await this.store.get<ChannelState>(CHANNEL_STATE_TABLE, id);
    if (state) return state.enabled;
    const definition = this.definitions.get(id as ChannelId);
    return definition ? definition.defaultEnabled : false;
  }
}
