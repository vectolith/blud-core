import type { InboundMessage, Transport } from "@blud/transport";

/**
 * Telegram bot transport: webhook in, Bot API out. Depends on @blud/transport
 * and nothing else in the workspace.
 */
export interface TelegramOptions {
  token: string;
  /** Set when the webhook is registered with secret_token. */
  webhookSecret?: string;
  apiBase?: string;
}

interface TelegramUpdate {
  message?: { message_id: number; text?: string; chat: { id: number }; from?: { id: number; username?: string } };
  edited_message?: { message_id: number; text?: string; chat: { id: number }; from?: { id: number; username?: string } };
}

export class TelegramTransport implements Transport {
  readonly id = "telegram";
  private readonly token: string;
  private readonly apiBase: string;
  private readonly webhookSecret?: string;

  constructor(options: TelegramOptions) {
    if (!options.token) throw new Error("telegram transport needs a bot token");
    this.token = options.token;
    this.apiBase = (options.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
    if (options.webhookSecret) this.webhookSecret = options.webhookSecret;
  }

  async verify(headers: Headers, _rawBody: string, _url: string): Promise<void> {
    if (!this.webhookSecret) return;
    const given = headers.get("x-telegram-bot-api-secret-token");
    if (given !== this.webhookSecret) throw new Error("telegram: bad secret token");
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const update = JSON.parse(rawBody) as TelegramUpdate;
    const message = update.message ?? update.edited_message;
    if (!message || typeof message.text !== "string" || message.text.length === 0) return [];
    return [
      {
        channel: this.id,
        externalId: String(message.chat.id),
        replyTo: String(message.chat.id),
        userId: message.from ? String(message.from.id) : undefined,
        text: message.text,
        raw: update
      }
    ];
  }

  async send(replyTo: string, text: string): Promise<void> {
    const response = await fetch(this.apiBase + "/bot" + this.token + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: replyTo, text })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error("telegram send failed: " + response.status + " " + body.slice(0, 300));
    }
  }

  /** Register the webhook at startup when the operator asks for it. */
  async setWebhook(url: string): Promise<void> {
    const response = await fetch(this.apiBase + "/bot" + this.token + "/setWebhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, ...(this.webhookSecret ? { secret_token: this.webhookSecret } : {}) })
    });
    if (!response.ok) throw new Error("telegram setWebhook failed: " + response.status);
  }
}
