import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import type { Agent, AgentEvent, SessionRecord } from "@blud/core/agent.js";
import type { Config } from "@blud/core/config.js";
import type { Store } from "@blud/core/store.js";
import type { ToolRegistry } from "@blud/core/tools.js";
import type { SkillRegistry } from "@blud/skills";
import type { Scheduler } from "@blud/core/scheduler.js";
import type { ChannelAdapter } from "@blud/transport";
import type { ChannelRegistry } from "./channel-registry.js";
import { verifyLinearSignature } from "@blud/transports/adapters.js";
import { newId, nowIso } from "@blud/core/ids.js";
import type { SessionContext, TenantService } from "@blud/core/tenant.js";
import { BYOK_PROVIDERS } from "@blud/core/tenant.js";
import { AllRoutesFailedError, NoModelKeyError, type ModelRouter } from "@blud/core/router.js";
import { OpenAICompatibleModel } from "@blud/core/model.js";

const MAX_BODY_BYTES = 1024 * 1024;

export interface JobRecord {
  id: string;
  name: string;
  expression: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
}

export const JOBS = "jobs";

export interface ServerDeps {
  config: Config;
  store: Store;
  agent: Agent;
  tools: ToolRegistry;
  skills: SkillRegistry;
  channels: ChannelRegistry;
  adapters: Map<string, ChannelAdapter>;
  scheduler: Scheduler;
  consoleDir: string;
  log: (message: string) => void;
  /** Multi-tenant identity + BYOK. Only present when the store is Postgres. */
  tenant?: TenantService;
  /** Routes model calls: self ASH/FYR first, then BYOK, then pool. */
  router?: ModelRouter;
}

const SESSION_COOKIE = "blud_session";

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return SESSION_COOKIE + "=" + encodeURIComponent(token) + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json"
};

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

export function createRuntimeServer(deps: ServerDeps): Server {
  const { config, store, agent, tools, skills, channels, adapters, scheduler, consoleDir } = deps;
  const tenant = deps.tenant;
  const router = deps.router;

  const authorized = (req: IncomingMessage): boolean => {
    if (config.apiKey.length === 0) return true;
    const token = bearer(req);
    const header = req.headers["x-blud-key"];
    const supplied = typeof header === "string" ? header : token;
    return supplied === config.apiKey;
  };

  const serveStatic = (res: ServerResponse, pathname: string): boolean => {
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (relative.includes("..")) return false;
    const target = resolve(join(consoleDir, relative));
    if (!target.startsWith(resolve(consoleDir))) return false;
    if (!existsSync(target) || !statSync(target).isFile()) return false;
    res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream" });
    createReadStream(target).pipe(res);
    return true;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    const path = url.pathname;
    const method = req.method ?? "GET";

    try {
      if (path === "/healthz") {
        json(res, 200, {
          ok: true,
          version: "0.2.0",
          store: config.store.kind,
          uptimeSeconds: Math.round(process.uptime())
        });
        return;
      }

      if (path.startsWith("/api/")) {
        const readSession = async (req: IncomingMessage): Promise<SessionContext | undefined> => {
          const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
          return tenant && token ? tenant.session(token) : undefined;
        };
        const requireSession = async (req: IncomingMessage): Promise<SessionContext | undefined> => {
          const ctx = await readSession(req);
          if (!ctx) json(res, 401, { error: "unauthenticated" });
          return ctx;
        };

        if (!tenant) {
          json(res, 503, { error: "tenant features require BLUD_STORE=postgres" });
          return;
        }

        try {
          if (path === "/api/auth/signup" && method === "POST") {
            const body = JSON.parse(await readBody(req)) as { email?: string; password?: string };
            const result = await tenant.signup(body.email ?? "", body.password ?? "");
            res.setHeader("set-cookie", sessionCookie(result.token, 7 * 24 * 60 * 60));
            json(res, 201, { user: { id: result.ctx.userId, email: result.ctx.email }, tenantId: result.ctx.tenantId });
            return;
          }

          if (path === "/api/auth/login" && method === "POST") {
            const body = JSON.parse(await readBody(req)) as { email?: string; password?: string };
            const result = await tenant.login(body.email ?? "", body.password ?? "");
            if (!result) {
              json(res, 401, { error: "invalid credentials" });
              return;
            }
            res.setHeader("set-cookie", sessionCookie(result.token, 7 * 24 * 60 * 60));
            json(res, 200, { user: { id: result.ctx.userId, email: result.ctx.email }, tenantId: result.ctx.tenantId });
            return;
          }

          if (path === "/api/auth/logout" && method === "POST") {
            const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
            if (token) await tenant.logout(token);
            res.setHeader("set-cookie", SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
            json(res, 200, { ok: true });
            return;
          }

          if (path === "/api/me" && method === "GET") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            json(res, 200, { user: { id: ctx.userId, email: ctx.email }, tenantId: ctx.tenantId });
            return;
          }

          if (path === "/api/keys" && method === "GET") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            json(res, 200, { keys: await tenant.listKeys(ctx) });
            return;
          }

          if (path === "/api/keys" && method === "POST") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            const body = JSON.parse(await readBody(req)) as { provider?: string; key?: string };
            const provider = body.provider ?? "";
            const secret = (body.key ?? "").trim();
            const meta = BYOK_PROVIDERS[provider];
            if (!meta) {
              json(res, 400, { error: "unsupported provider", providers: Object.keys(BYOK_PROVIDERS) });
              return;
            }
            if (secret.length < 20) {
              json(res, 400, { error: "key looks too short for " + provider });
              return;
            }
            const ping = new OpenAICompatibleModel({
              baseUrl: meta.baseUrl,
              apiKey: secret,
              model: meta.defaultModel,
              maxTokens: 1
            });
            try {
              await ping.complete({ messages: [{ role: "user", content: "ping" }], tools: [] });
            } catch (error) {
              json(res, 400, { error: "provider rejected the key: " + (error as Error).message });
              return;
            }
            const saved = await tenant.putKey(ctx, provider, secret);
            json(res, 201, { key: saved });
            return;
          }

          const keyDelete = /^\/api\/keys\/([a-z0-9-]+)$/.exec(path);
          if (keyDelete && method === "DELETE") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            const removed = await tenant.revokeKey(ctx, keyDelete[1] as string);
            json(res, removed ? 200 : 404, { removed });
            return;
          }

          if (path === "/api/usage" && method === "GET") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            json(res, 200, { usage: await tenant.usage(ctx) });
            return;
          }

          if (path === "/api/chat" && method === "POST") {
            const ctx = await requireSession(req);
            if (!ctx) return;
            if (!router) {
              json(res, 503, { error: "model routing is not configured" });
              return;
            }
            const body = JSON.parse(await readBody(req)) as { text?: string };
            const text = body.text ?? "";
            if (text.trim().length === 0) {
              json(res, 400, { error: "text is required" });
              return;
            }
            const routed = await router.complete(ctx, { messages: [{ role: "user", content: text }], tools: [] });
            json(res, 200, { reply: routed.completion.content, route: routed.route, provider: routed.provider, model: routed.model });
            return;
          }

          json(res, 404, { error: "not found" });
          return;
        } catch (error) {
          if (error instanceof NoModelKeyError) {
            json(res, 402, { error: "no_model_key", providers: error.providers });
            return;
          }
          if (error instanceof AllRoutesFailedError) {
            json(res, 429, { error: "all_routes_failed", tried: error.tried });
            return;
          }
          const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
          json(res, status, { error: (error as Error).message });
          return;
        }
      }

      if (method === "GET" && !path.startsWith("/v1/")) {
        if (serveStatic(res, path)) return;
      }

      if (!path.startsWith("/v1/")) {
        json(res, 404, { error: "not found" });
        return;
      }

      // Channel metadata is the console's bootstrap and holds no secrets.
      const publicRead = method === "GET" && path === "/v1/channels";
      if (!publicRead && !authorized(req)) {
        json(res, 401, { error: "missing or invalid api key" });
        return;
      }

      /* ---- channels */

      if (path === "/v1/channels" && method === "GET") {
        json(res, 200, { channels: await channels.list() });
        return;
      }

      const channelMatch = /^\/v1\/channels\/([a-z0-9-]+)$/.exec(path);
      if (channelMatch && (method === "POST" || method === "PATCH")) {
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        if (typeof body.enabled !== "boolean") {
          json(res, 400, { error: "enabled must be a boolean" });
          return;
        }
        const definition = await channels.setEnabled(channelMatch[1] ?? "", body.enabled);
        json(res, 200, { channel: { ...definition, enabled: body.enabled } });
        return;
      }

      /* ---- introspection */

      if (path === "/v1/skills" && method === "GET") {
        json(res, 200, { skills: skills.listSkills() });
        return;
      }

      if (path === "/v1/tools" && method === "GET") {
        json(res, 200, { tools: tools.specs() });
        return;
      }

      /* ---- sessions */

      if (path === "/v1/sessions" && method === "GET") {
        const sessions = (await agent.listSessions()).slice(0, 50).map((session) => ({
          id: session.id,
          channel: session.channel,
          updatedAt: session.updatedAt,
          messages: session.messages.length
        }));
        json(res, 200, { sessions });
        return;
      }

      if (path === "/v1/sessions" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { channel?: string; externalId?: string; skills?: string[] };
        if (typeof body.channel !== "string") {
          json(res, 400, { error: "channel is required" });
          return;
        }
        const session = await agent.createSession(body.channel, body.externalId, body.skills ?? []);
        json(res, 201, { session: { id: session.id, channel: session.channel } });
        return;
      }

      const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
      if (sessionMatch && method === "GET") {
        const session = await agent.getSession(sessionMatch[1] as string);
        if (!session) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        json(res, 200, { session });
        return;
      }

      const messageMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/messages$/.exec(path);
      if (messageMatch && method === "POST") {
        const sessionId = messageMatch[1] as string;
        const body = JSON.parse(await readBody(req)) as { text?: string };
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");
        if (!wantsStream) {
          const events: AgentEvent[] = await agent.run(sessionId, body.text, () => undefined);
          json(res, 200, { events });
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no"
        });
        res.write(":open\n\n");
        const startedAt = Date.now();
        const send = (event: AgentEvent) => {
          res.write("event: " + event.type + "\n");
          res.write("data: " + JSON.stringify(event) + "\n\n");
        };
        await agent.run(sessionId, body.text, send);
        res.write("event: done\ndata: {\"ms\":" + (Date.now() - startedAt) + "}\n\n");
        res.end();
        return;
      }

      /* ---- one-shot chat over the API channel */

      if (path === "/v1/chat" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { text?: string; sessionId?: string; skills?: string[] };
        if (typeof body.text !== "string") {
          json(res, 400, { error: "text is required" });
          return;
        }
        const session = body.sessionId
          ? await agent.getSession(body.sessionId)
          : await agent.createSession("api", undefined, body.skills ?? []);
        if (!session) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        const events: AgentEvent[] = await agent.run(session.id, body.text, () => undefined);
        const replies = events.filter((event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message");
        const last = [...replies].reverse().find((event) => event.message.role === "assistant");
        json(res, 200, {
          sessionId: session.id,
          reply: last ? last.message.content : "",
          toolCalls: events.filter((event) => event.type === "tool_result").length,
          events: events.length
        });
        return;
      }

      /* ---- scheduler jobs */

      if (path === "/v1/jobs" && method === "GET") {
        json(res, 200, { jobs: await store.list<JobRecord>(JOBS), scheduled: scheduler.list() });
        return;
      }

      if (path === "/v1/jobs" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { name?: string; expression?: string; prompt?: string };
        if (typeof body.expression !== "string" || typeof body.prompt !== "string") {
          json(res, 400, { error: "expression and prompt are required" });
          return;
        }
        const job: JobRecord = {
          id: newId("job"),
          name: body.name ?? "job",
          expression: body.expression,
          prompt: body.prompt,
          enabled: true,
          createdAt: nowIso()
        };
        try {
          scheduler.schedule(job.id, job.expression, () => runJob(job.id));
        } catch (error) {
          json(res, 400, { error: "invalid cron expression: " + (error as Error).message });
          return;
        }
        await store.put(JOBS, job);
        json(res, 201, { job });
        return;
      }

      const jobMatch = /^\/v1\/jobs\/([A-Za-z0-9_-]+)$/.exec(path);
      if (jobMatch && method === "DELETE") {
        const id = jobMatch[1] as string;
        scheduler.unschedule(id);
        const existed = await store.remove(JOBS, id);
        json(res, existed ? 200 : 404, { removed: existed });
        return;
      }

      /* ---- channel webhooks */

      const webhookMatch = /^\/v1\/webhooks\/([a-z0-9-]+)$/.exec(path);
      if (webhookMatch && method === "POST") {
        const channelId = webhookMatch[1] as string;
        const adapter = adapters.get(channelId);
        if (!adapter) {
          json(res, 404, { error: "no adapter for " + channelId });
          return;
        }
        if (!(await channels.isEnabled(channelId))) {
          json(res, 403, { error: "channel disabled: " + channelId });
          return;
        }

        const raw = await readBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(","));
        }

        if (channelId === "linear") {
          const secret = process.env.LINEAR_WEBHOOK_SECRET ?? "";
          try {
            verifyLinearSignature(secret, raw, headers.get("linear-signature"));
          } catch (error) {
            json(res, 401, { error: (error as Error).message });
            return;
          }
        } else {
          await adapter.verify(headers, raw, "http://" + (req.headers.host ?? "localhost") + path);
        }

        const handshake = adapter.handshake?.(raw);
        if (handshake) {
          json(res, 200, handshake);
          return;
        }

        if (JSON.parse(raw || "{}").type === "url_verification") {
          const challenge = (JSON.parse(raw) as { challenge?: string }).challenge ?? "";
          json(res, 200, { challenge });
          return;
        }

        const inbound = await adapter.parse(headers, raw);
        for (const message of inbound) {
          const session = await agent.sessionFor(message.channel, message.externalId, ["computer"]);
          let reply = "";
          await agent.run(session.id, message.text, (event) => {
            if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
          });
          if (reply.trim().length > 0) await adapter.send(message.replyTo, reply);
        }
        json(res, 200, { accepted: inbound.length });
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log("request failed: " + method + " " + path + ": " + message);
      if (res.headersSent) {
        res.end();
        return;
      }
      json(res, 500, { error: message });
    }
  });

  async function runJob(jobId: string): Promise<void> {
    const job = await store.get<JobRecord>(JOBS, jobId);
    if (!job || !job.enabled) return;
    deps.log("cron firing " + job.name + " (" + job.expression + ")");
    const session = await agent.sessionFor("cron", job.id, ["computer", "scheduling"]);
    await agent.run(session.id, job.prompt, () => undefined);
    job.lastRunAt = nowIso();
    await store.put(JOBS, job);
  }

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  return server;
}

export type { SessionRecord };
