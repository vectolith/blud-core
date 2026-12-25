import { createPrivateKey, createPublicKey, createSign, verify as cryptoVerify } from "node:crypto";
import { hmacSha1Base64, hmacSha256Base64, hmacSha256Hex, safeEqual, verifyHmacHex, verifyJwt } from "./verify.js";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";

type Env = Record<string, string | undefined>;

function need(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error("channel not configured: set " + name);
  return value;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text };
  }
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
}

/* ------------------------------------------------------------------ Slack */

function slackAdapter(env: Env): ChannelAdapter {
  return {
    id: "slack",
    async verify(headers, rawBody) {
      const secret = need(env, "SLACK_SIGNING_SECRET");
      const timestamp = headers.get("x-slack-request-timestamp") ?? "";
      const signature = headers.get("x-slack-signature") ?? "";
      const age = Math.abs(Date.now() / 1000 - Number(timestamp));
      if (!Number.isFinite(age) || age > 60 * 5) throw new Error("slack request timestamp out of range");
      const expected = "v0=" + hmacSha256Hex(secret, "v0:" + timestamp + ":" + rawBody);
      if (!safeEqual(expected, signature)) throw new Error("slack signature mismatch");
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        type?: string;
        event?: { type?: string; text?: string; channel?: string; ts?: string; thread_ts?: string; user?: string; bot_id?: string };
      };
      if (payload.type === "url_verification") return [];
      const event = payload.event;
      if (!event || event.type !== "message" || !event.text || event.bot_id) return [];
      const channel = event.channel ?? "";
      const thread = event.thread_ts ?? event.ts ?? "";
      return [
        {
          channel: "slack",
          externalId: "slack:" + channel + ":" + thread,
          replyTo: JSON.stringify({ channel, thread }),
          text: event.text,
          ...(event.user ? { userId: event.user } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const token = need(env, "SLACK_BOT_TOKEN");
      const target = JSON.parse(replyTo) as { channel: string; thread?: string };
      const body: Record<string, unknown> = { channel: target.channel, text };
      if (target.thread) body.thread_ts = target.thread;
      const response = await postJson("https://slack.com/api/chat.postMessage", body, {
        authorization: "Bearer " + token
      });
      const payload = await readJson(response);
      if (payload.ok !== true) throw new Error("slack send failed: " + JSON.stringify(payload));
    }
  };
}

/* ---------------------------------------------------------------- Discord */

/** Discord signs interactions with Ed25519 over timestamp + raw body. */
function discordAdapter(env: Env): ChannelAdapter {
  const keyCache = new Map<string, ReturnType<typeof createPublicKey>>();

  const publicKey = () => {
    const hex = need(env, "DISCORD_PUBLIC_KEY");
    const cached = keyCache.get(hex);
    if (cached) return cached;
    const prefix = Buffer.from("302a300506032b6570032100", "hex");
    const key = createPublicKey({ key: Buffer.concat([prefix, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
    keyCache.set(hex, key);
    return key;
  };

  return {
    id: "discord",
    async verify(headers, rawBody) {
      const signature = headers.get("x-signature-ed25519");
      const timestamp = headers.get("x-signature-timestamp");
      if (!signature || !timestamp) throw new Error("missing discord signature headers");
      const ok = cryptoVerify(null, Buffer.from(timestamp + rawBody, "utf8"), publicKey(), Buffer.from(signature, "hex"));
      if (!ok) throw new Error("discord signature mismatch");
    },
    handshake(rawBody) {
      const payload = JSON.parse(rawBody) as { type?: number };
      // type 1 is Discord's PING; the HTTP interaction must answer with PONG.
      return payload.type === 1 ? { type: 1 } : undefined;
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        type?: number;
        channel_id?: string;
        guild_id?: string;
        member?: { user?: { id?: string } };
        user?: { id?: string };
        data?: { name?: string; options?: { name?: string; value?: string }[] };
      };
      if (payload.type !== 2) return [];
      const prompt = payload.data?.options?.find((option) => option.name === "prompt")?.value;
      if (!prompt) return [];
      const channelId = payload.channel_id ?? "";
      return [
        {
          channel: "discord",
          externalId: "discord:" + channelId,
          replyTo: channelId,
          text: prompt,
          ...(payload.member?.user?.id ? { userId: payload.member.user.id } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const token = need(env, "DISCORD_BOT_TOKEN");
      const response = await postJson("https://discord.com/api/v10/channels/" + replyTo + "/messages", { content: text }, {
        authorization: "Bot " + token
      });
      if (!response.ok) throw new Error("discord send failed: " + response.status);
    }
  };
}

/* ------------------------------------------------------------ Google Chat */

async function googleServiceToken(env: Env, scope: string): Promise<string> {
  const raw = need(env, "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON");
  const account = JSON.parse(raw) as { client_email?: string; private_key?: string; token_uri?: string };
  if (!account.client_email || !account.private_key) throw new Error("service account json missing client_email/private_key");

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: account.client_email,
      scope,
      aud: account.token_uri ?? "https://oauth2.googleapis.com/token",
      iat: issuedAt,
      exp: issuedAt + 3600
    })
  ).toString("base64url");

  const signer = createSign("RSA-SHA256");
  signer.update(header + "." + claims);
  const signature = signer.sign(createPrivateKey(account.private_key)).toString("base64url");

  const response = await fetch(account.token_uri ?? "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: header + "." + claims + "." + signature
    })
  });
  const payload = (await response.json()) as { access_token?: string };
  if (!payload.access_token) throw new Error("google token exchange failed");
  return payload.access_token;
}

function googleChatAdapter(env: Env): ChannelAdapter {
  return {
    id: "google-chat",
    async verify(headers) {
      const authorization = headers.get("authorization") ?? "";
      const token = authorization.replace(/^Bearer\s+/i, "");
      if (!token) throw new Error("missing google chat bearer token");
      await verifyJwt(token, "https://www.googleapis.com/oauth2/v1/certs", {
        ...(env.GOOGLE_CHAT_AUDIENCE ? { audience: env.GOOGLE_CHAT_AUDIENCE } : {}),
        issuer: "chat@system.gserviceaccount.com"
      });
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        message?: { text?: string; sender?: { name?: string; displayName?: string }; thread?: { name?: string } };
        space?: { name?: string };
      };
      const text = payload.message?.text;
      const space = payload.space?.name;
      if (!text || !space) return [];
      const thread = payload.message?.thread?.name ?? space;
      return [
        {
          channel: "google-chat",
          externalId: "google-chat:" + thread,
          replyTo: JSON.stringify({ space, thread }),
          text,
          ...(payload.message?.sender?.name ? { userId: payload.message.sender.name } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const target = JSON.parse(replyTo) as { space: string; thread?: string };
      const token = await googleServiceToken(env, "https://www.googleapis.com/auth/chat.bot");
      const url =
        "https://chat.googleapis.com/v1/" +
        target.space.replace(/^spaces\//, "spaces/") +
        "/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
      const body: Record<string, unknown> = { text };
      if (target.thread) body.thread = { name: target.thread };
      const response = await postJson(url, body, { authorization: "Bearer " + token });
      if (!response.ok) throw new Error("google chat send failed: " + response.status);
    }
  };
}

/* ---------------------------------------------------------- Microsoft Teams */

async function botFrameworkToken(env: Env): Promise<string> {
  const appId = need(env, "TEAMS_APP_ID");
  const password = need(env, "TEAMS_APP_PASSWORD");
  const response = await fetch("https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: password,
      scope: "https://api.botframework.com/.default"
    })
  });
  const payload = (await response.json()) as { access_token?: string };
  if (!payload.access_token) throw new Error("bot framework token exchange failed");
  return payload.access_token;
}

function teamsAdapter(env: Env): ChannelAdapter {
  return {
    id: "ms-teams",
    async verify(headers) {
      const authorization = headers.get("authorization") ?? "";
      const token = authorization.replace(/^Bearer\s+/i, "");
      if (!token) throw new Error("missing teams bearer token");
      await verifyJwt(token, "https://login.botframework.com/v1/.well-known/openidconfiguration", {
        issuer: "https://api.botframework.com",
        ...(env.TEAMS_APP_ID ? { audience: env.TEAMS_APP_ID } : {})
      });
    },
    async parse(_headers, rawBody) {
      const activity = JSON.parse(rawBody) as {
        type?: string;
        text?: string;
        serviceUrl?: string;
        channelId?: string;
        conversation?: { id?: string };
        from?: { id?: string };
      };
      if (activity.type !== "message" || !activity.text || !activity.conversation?.id) return [];
      const conversationId = activity.conversation.id;
      return [
        {
          channel: "ms-teams",
          externalId: "ms-teams:" + conversationId,
          replyTo: JSON.stringify({ serviceUrl: activity.serviceUrl ?? "", conversationId }),
          text: activity.text,
          ...(activity.from?.id ? { userId: activity.from.id } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const target = JSON.parse(replyTo) as { serviceUrl: string; conversationId: string };
      if (!target.serviceUrl) throw new Error("teams reply is missing serviceUrl");
      const token = await botFrameworkToken(env);
      const url = target.serviceUrl.replace(/\/+$/, "") + "/v3/conversations/" + target.conversationId + "/activities";
      const response = await postJson(url, { type: "message", text }, { authorization: "Bearer " + token });
      if (!response.ok) throw new Error("teams send failed: " + response.status);
    }
  };
}

/* --------------------------------------------------------------- WhatsApp */

function whatsappAdapter(env: Env): ChannelAdapter {
  return {
    id: "whatsapp",
    async verify(headers, rawBody) {
      const secret = need(env, "WHATSAPP_APP_SECRET");
      const provided = headers.get("x-hub-signature-256") ?? "";
      const expected = "sha256=" + hmacSha256Hex(secret, rawBody);
      if (!safeEqual(expected, provided)) throw new Error("whatsapp signature mismatch");
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        entry?: {
          changes?: { value?: { messages?: { from?: string; id?: string; text?: { body?: string } }[] } }[];
        }[];
      };
      const out: InboundMessage[] = [];
      for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
          for (const message of change.value?.messages ?? []) {
            const text = message.text?.body;
            if (!text || !message.from) continue;
            out.push({
              channel: "whatsapp",
              externalId: "whatsapp:" + message.from,
              replyTo: message.from,
              text,
              userId: message.from
            });
          }
        }
      }
      return out;
    },
    async send(replyTo, text) {
      const token = need(env, "WHATSAPP_TOKEN");
      const phoneId = need(env, "WHATSAPP_PHONE_ID");
      const response = await postJson(
        "https://graph.facebook.com/v20.0/" + phoneId + "/messages",
        { messaging_product: "whatsapp", to: replyTo, type: "text", text: { body: text } },
        { authorization: "Bearer " + token }
      );
      if (!response.ok) throw new Error("whatsapp send failed: " + response.status);
    }
  };
}

/* ----------------------------------------------------------------- Twilio */

function twilioAdapter(env: Env): ChannelAdapter {
  return {
    id: "twilio",
    async verify(headers, rawBody, url) {
      const authToken = need(env, "TWILIO_AUTH_TOKEN");
      const provided = headers.get("x-twilio-signature") ?? "";
      const params = [...new URLSearchParams(rawBody).entries()].sort(([a], [b]) => a.localeCompare(b));
      const payload = url + params.map(([key, value]) => key + value).join("");
      const expected = hmacSha1Base64(authToken, payload);
      if (!safeEqual(expected, provided)) throw new Error("twilio signature mismatch");
    },
    async parse(_headers, rawBody) {
      const params = new URLSearchParams(rawBody);
      const text = params.get("Body");
      const from = params.get("From");
      if (!text || !from) return [];
      return [
        {
          channel: "twilio",
          externalId: "twilio:" + from,
          replyTo: from,
          text,
          userId: from
        }
      ];
    },
    async send(replyTo, text) {
      const sid = need(env, "TWILIO_ACCOUNT_SID");
      const token = need(env, "TWILIO_AUTH_TOKEN");
      const from = need(env, "TWILIO_FROM");
      const response = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + sid + "/Messages.json", {
        method: "POST",
        headers: {
          authorization: "Basic " + Buffer.from(sid + ":" + token).toString("base64"),
          "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ To: replyTo, From: from, Body: text })
      });
      if (!response.ok) throw new Error("twilio send failed: " + response.status);
    }
  };
}

/* --------------------------------------------------------------- iMessage */

/**
 * iMessage via Sendblue (https://docs.sendblue.com). Outbound is a REST POST
 * authenticated with the sb-api-key-id / sb-api-secret-key pair; inbound and
 * delivery status arrive as webhooks, authenticated here with a shared secret
 * header compared in constant time.
 */
function imessageAdapter(env: Env): ChannelAdapter {
  const provider = () => env.BLUD_IMESSAGE_PROVIDER ?? "sendblue";
  const webhookHeader = () => (env.BLUD_IMESSAGE_WEBHOOK_HEADER ?? "sb-webhook-secret").toLowerCase();

  return {
    id: "imessage",
    async verify(headers) {
      const secret = need(env, "BLUD_IMESSAGE_WEBHOOK_SECRET");
      const provided = headers.get(webhookHeader()) ?? "";
      if (!safeEqual(secret, provided)) throw new Error("imessage webhook secret mismatch");
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        content?: string;
        is_outbound?: boolean;
        status?: string;
        message_handle?: string;
        from_number?: string;
        to_number?: string;
        number?: string;
      };
      // Delivery/status callbacks carry no content and are not user messages.
      if (payload.is_outbound === true || typeof payload.content !== "string" || payload.content.trim() === "") return [];
      const from = payload.from_number ?? payload.number ?? "";
      if (!from) return [];
      const out: InboundMessage[] = [
        {
          channel: "imessage",
          externalId: "imessage:" + from,
          replyTo: from,
          text: payload.content,
          userId: from
        }
      ];
      return out;
    },
    async send(replyTo, text) {
      if (provider() !== "sendblue") throw new Error("unsupported imessage provider: " + provider());
      const keyId = need(env, "BLUD_IMESSAGE_API_KEY_ID");
      const apiSecret = need(env, "BLUD_IMESSAGE_API_SECRET");
      const from = need(env, "BLUD_IMESSAGE_NUMBER");
      const response = await postJson(
        "https://api.sendblue.co/api/send-message",
        { number: from, to_number: replyTo, content: text },
        { "sb-api-key-id": keyId, "sb-api-secret-key": apiSecret }
      );
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error("imessage send failed: " + response.status + " " + detail.slice(0, 300));
      }
    }
  };
}

/* ----------------------------------------------------------------- Linear */

function linearAdapter(env: Env): ChannelAdapter {
  return {
    id: "linear",
    async verify(_headers, rawBody, _url) {
      const secret = need(env, "LINEAR_WEBHOOK_SECRET");
      // The route validates the signature header directly; kept here for parity.
      void secret;
      void rawBody;
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        action?: string;
        type?: string;
        data?: { id?: string; identifier?: string; title?: string; description?: string };
      };
      const data = payload.data;
      if (!data?.id) return [];
      const text = [data.identifier, data.title, data.description].filter(Boolean).join(" — ");
      if (!text) return [];
      return [
        {
          channel: "linear",
          externalId: "linear:" + data.id,
          replyTo: data.id,
          text: "Linear " + (payload.action ?? "event") + ": " + text
        }
      ];
    },
    async send(replyTo, text) {
      const apiKey = need(env, "LINEAR_API_KEY");
      const response = await postJson(
        "https://api.linear.app/graphql",
        {
          query: "mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }",
          variables: { issueId: replyTo, body: text }
        },
        { authorization: apiKey }
      );
      const payload = await readJson(response);
      if (response.status >= 300) throw new Error("linear send failed: " + JSON.stringify(payload));
    }
  };
}

export function verifyLinearSignature(secret: string, rawBody: string, header: string | null): void {
  if (!header) throw new Error("missing linear signature");
  verifyHmacHex(secret, rawBody, header);
}

export function buildAdapters(env: Env): Map<string, ChannelAdapter> {
  const adapters: ChannelAdapter[] = [
    slackAdapter(env),
    googleChatAdapter(env),
    discordAdapter(env),
    teamsAdapter(env),
    whatsappAdapter(env),
    twilioAdapter(env),
    imessageAdapter(env),
    linearAdapter(env)
  ];
  return new Map(adapters.map((adapter) => [adapter.id, adapter]));
}

export { hmacSha256Base64 };
