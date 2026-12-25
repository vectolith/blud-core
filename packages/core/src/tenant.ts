import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";

import { decryptSecret, encryptSecret, keyLast4, parseEncryptionSecret } from "./crypto.js";

const { Pool } = pg;
const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, len: number) => Promise<Buffer>;

/** Providers Blud supports for BYOK. All speak the OpenAI chat API. */
export const BYOK_PROVIDERS: Record<string, { label: string; baseUrl: string; defaultModel: string }> = {
  gemini: {
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.0-flash"
  },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "llama-3.1-8b-instant" },
  mistral: { label: "Mistral", baseUrl: "https://api.mistral.ai/v1", defaultModel: "mistral-small-latest" }
};

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionContext {
  sessionId: string;
  userId: string;
  tenantId: string;
  email: string;
}

export interface KeyMetadata {
  provider: string;
  keyLast4: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UsageRow {
  provider: string;
  model: string;
  route: string;
  poolMode: boolean;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  day: string;
}

export class AuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function sanitize(ns: string): string {
  return (ns || "blud").replace(/[^a-z0-9_]/gi, "_") + "_";
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return "scrypt$" + salt.toString("base64") + "$" + derived.toString("base64");
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1] as string, "base64");
  const expected = Buffer.from(parts[2] as string, "base64");
  const derived = await scrypt(password, salt, expected.length);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/**
 * Postgres-backed multi-tenant identity, BYOK key storage, usage ledger and the
 * shared model pool. Each row is scoped by tenant_id taken from the session, and
 * RLS policies (blud.tenant_id) mean an unscoped query sees nothing.
 */
export class TenantService {
  private readonly pool: pg.Pool;
  private readonly t: string;
  private encryptionKey: Buffer;
  private ready = false;

  constructor(options: { connectionString: string; namespace?: string; poolMax?: number; encryptionSecret?: string }) {
    if (!options.connectionString) throw new Error("TenantService needs a connection string");
    this.t = sanitize(options.namespace ?? "blud");
    this.encryptionKey = options.encryptionSecret ? parseEncryptionSecret(options.encryptionSecret) : Buffer.alloc(32);
    this.pool = new Pool({ connectionString: options.connectionString, max: options.poolMax ?? 10, application_name: "blud" });
  }

  async init(): Promise<void> {
    if (this.ready) return;
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1))", ["blud:tenant-migrate"]);
      for (const sql of this.ddl()) await client.query(sql);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    this.ready = true;
  }

  private ddl(): string[] {
    const t = this.t;
    const policies: string[] = [];
    const rls = (table: string) => {
      policies.push("alter table " + t + table + " enable row level security;");
      policies.push("drop policy if exists " + t + table + "_tenant on " + t + table + ";");
      policies.push(
        "create policy " + t + table + "_tenant on " + t + table +
          " using (tenant_id = current_setting('blud.tenant_id', true));"
      );
    };
    const list = [
      "create table if not exists " + t + "users (id text primary key, email text unique not null, password_hash text not null, created_at timestamptz not null default now());",
      "create table if not exists " + t + "tenants (id text primary key, name text not null, created_at timestamptz not null default now());",
      "create table if not exists " + t + "memberships (tenant_id text not null, user_id text not null, role text not null default 'owner', created_at timestamptz not null default now(), primary key (tenant_id, user_id));",
      "create table if not exists " + t + "sessions (id text primary key, token_hash text unique not null, user_id text not null, tenant_id text not null, created_at timestamptz not null default now(), last_seen_at timestamptz not null default now(), expires_at timestamptz not null);",
      "create table if not exists " + t + "provider_keys (id text primary key, tenant_id text not null, user_id text not null, provider text not null, enc_blob text not null, key_last4 text not null, created_at timestamptz not null default now(), last_used_at timestamptz, revoked_at timestamptz);",
      "create unique index if not exists " + t + "provider_keys_unique on " + t + "provider_keys (tenant_id, user_id, provider) where revoked_at is null;",
      "create table if not exists " + t + "model_usage (id text primary key, tenant_id text not null, user_id text not null, provider text not null, model text not null, requests bigint not null default 0, tokens_in bigint not null default 0, tokens_out bigint not null default 0, day date not null, pool_mode boolean not null default false, provider_key_id text, route text not null default 'self', created_at timestamptz not null default now(), updated_at timestamptz not null default now());",
      "create unique index if not exists " + t + "model_usage_unique on " + t + "model_usage (tenant_id, user_id, provider, model, day, pool_mode, route);",
      "create table if not exists " + t + "model_pool_budget (provider text not null, day date not null, requests_used bigint not null default 0, tokens_used bigint not null default 0, primary key (provider, day));",
      "create table if not exists " + t + "model_pool_tenant (provider text not null, tenant_id text not null, day date not null, requests_used bigint not null default 0, primary key (provider, tenant_id, day));",
      "create table if not exists " + t + "spaces (id text primary key, tenant_id text not null, user_id text not null, hf_space_id text, url text, status text not null default 'unset', hf_token_blob text, hf_token_last4 text, last_health_at timestamptz, created_at timestamptz not null default now());"
    ];
    rls("provider_keys");
    rls("model_usage");
    rls("sessions");
    rls("memberships");
    rls("spaces");
    return [...list, ...policies];
  }

  /** Set the tenant GUC for the duration of a statement, so RLS can see it. */
  private async scoped<T>(tenantId: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("select set_config('blud.tenant_id', $1, false)", [tenantId]);
      return await run(client);
    } finally {
      await client.query("select set_config('blud.tenant_id', '', false)").catch(() => undefined);
      client.release();
    }
  }

  /* ---- auth ---- */

  async signup(email: string, password: string): Promise<{ ctx: SessionContext; token: string; expiresAt: Date }> {
    await this.init();
    const normalized = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) throw new AuthError("invalid email");
    if (password.length < 8) throw new AuthError("password must be at least 8 characters");

    const passwordHash = await hashPassword(password);
    const userId = "usr_" + randomUUID();
    const tenantId = "tnt_" + randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("insert into " + this.t + "users (id, email, password_hash) values ($1, $2, $3)", [
        userId,
        normalized,
        passwordHash
      ]);
      await client.query("insert into " + this.t + "tenants (id, name) values ($1, $2)", [tenantId, normalized.split("@")[0] + "'s workspace"]);
      await client.query("insert into " + this.t + "memberships (tenant_id, user_id, role) values ($1, $2, 'owner')", [tenantId, userId]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      if ((error as { code?: string }).code === "23505") throw new AuthError("email already registered", 409);
      throw error;
    } finally {
      client.release();
    }
    const session = await this.createSession(userId, tenantId);
    return { ctx: { sessionId: session.id, userId, tenantId, email: normalized }, token: session.token, expiresAt: session.expiresAt };
  }

  async login(email: string, password: string): Promise<{ ctx: SessionContext; token: string; expiresAt: Date } | null> {
    await this.init();
    const normalized = email.trim().toLowerCase();
    const user = await this.pool.query<{ id: string; password_hash: string }>(
      "select id, password_hash from " + this.t + "users where email = $1",
      [normalized]
    );
    const row = user.rows[0];
    if (!row) return null;
    if (!(await verifyPassword(password, row.password_hash))) return null;
    const membership = await this.pool.query<{ tenant_id: string }>(
      "select tenant_id from " + this.t + "memberships where user_id = $1 order by created_at limit 1",
      [row.id]
    );
    const tenantId = membership.rows[0]?.tenant_id;
    if (!tenantId) return null;
    const session = await this.createSession(row.id, tenantId);
    return { ctx: { sessionId: session.id, userId: row.id, tenantId, email: normalized }, token: session.token, expiresAt: session.expiresAt };
  }

  private async createSession(userId: string, tenantId: string): Promise<{ id: string; token: string; expiresAt: Date }> {
    const id = "ses_" + randomUUID();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.pool.query(
      "insert into " + this.t + "sessions (id, token_hash, user_id, tenant_id, expires_at) values ($1, $2, $3, $4, $5)",
      [id, sha256(token), userId, tenantId, expiresAt.toISOString()]
    );
    return { id, token, expiresAt };
  }

  /** Resolve a cookie token to a session context, or undefined when expired/forged. */
  async session(token: string): Promise<SessionContext | undefined> {
    if (!token) return undefined;
    await this.init();
    const result = await this.pool.query<{
      id: string;
      user_id: string;
      tenant_id: string;
      email: string;
      expires_at: Date;
    }>(
      "select s.id, s.user_id, s.tenant_id, u.email, s.expires_at from " + this.t + "sessions s " +
        "join " + this.t + "users u on u.id = s.user_id " +
        "where s.token_hash = $1 and s.expires_at > now()",
      [sha256(token)]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    // Rolling expiry: refresh last_seen and push expiry when more than half spent.
    const created = await this.pool.query(
      "update " + this.t + "sessions set last_seen_at = now(), expires_at = case when expires_at - now() < interval '3 days' then now() + interval '7 days' else expires_at end where id = $1 returning expires_at",
      [row.id]
    );
    void created;
    return { sessionId: row.id, userId: row.user_id, tenantId: row.tenant_id, email: row.email };
  }

  async logout(token: string): Promise<void> {
    if (!token) return;
    await this.init();
    await this.pool.query("delete from " + this.t + "sessions where token_hash = $1", [sha256(token)]);
  }

  /* ---- BYOK keys ---- */

  async putKey(ctx: SessionContext, provider: string, secret: string): Promise<KeyMetadata> {
    await this.init();
    const meta = BYOK_PROVIDERS[provider];
    if (!meta) throw new AuthError("unsupported provider: " + provider);
    if (secret.trim().length < 20) throw new AuthError("key looks too short for " + provider);
    const encrypted = encryptSecret(this.encryptionKey, secret.trim());
    const id = "key_" + randomUUID();
    await this.scoped(ctx.tenantId, async (client) => {
      await client.query(
        "insert into " + this.t + "provider_keys (id, tenant_id, user_id, provider, enc_blob, key_last4) values ($1, $2, $3, $4, $5, $6) " +
          "on conflict (tenant_id, user_id, provider) where revoked_at is null do update set enc_blob = excluded.enc_blob, key_last4 = excluded.key_last4, created_at = now(), revoked_at = null",
        [id, ctx.tenantId, ctx.userId, provider, encrypted, keyLast4(secret)]
      );
    });
    const keys = await this.listKeys(ctx);
    const saved = keys.find((key) => key.provider === provider);
    if (!saved) throw new Error("key save failed");
    return saved;
  }

  async listKeys(ctx: SessionContext): Promise<KeyMetadata[]> {
    await this.init();
    return this.scoped(ctx.tenantId, async (client) => {
      const result = await client.query<{ provider: string; key_last4: string; created_at: Date; last_used_at: Date | null }>(
        "select provider, key_last4, created_at, last_used_at from " + this.t + "provider_keys " +
          "where tenant_id = $1 and user_id = $2 and revoked_at is null order by created_at",
        [ctx.tenantId, ctx.userId]
      );
      return result.rows.map((row) => ({
        provider: row.provider,
        keyLast4: row.key_last4,
        createdAt: row.created_at.toISOString(),
        lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null
      }));
    });
  }

  async revokeKey(ctx: SessionContext, provider: string): Promise<boolean> {
    await this.init();
    return this.scoped(ctx.tenantId, async (client) => {
      const result = await client.query(
        "update " + this.t + "provider_keys set revoked_at = now() where tenant_id = $1 and user_id = $2 and provider = $3 and revoked_at is null",
        [ctx.tenantId, ctx.userId, provider]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  /**
   * Decrypt a key ONLY for a model call. Callers pass the tenant/user from the
   * session; there is no path that returns plaintext to an HTTP response.
   */
  async decryptKey(tenantId: string, userId: string, provider: string): Promise<string | undefined> {
    await this.init();
    const result = await this.scoped(tenantId, async (client) =>
      client.query<{ enc_blob: string }>(
        "select enc_blob from " + this.t + "provider_keys where tenant_id = $1 and user_id = $2 and provider = $3 and revoked_at is null",
        [tenantId, userId, provider]
      )
    );
    const row = result.rows[0];
    if (!row) return undefined;
    await this.scoped(tenantId, async (client) =>
      client.query("update " + this.t + "provider_keys set last_used_at = now() where tenant_id = $1 and user_id = $2 and provider = $3 and revoked_at is null", [
        tenantId,
        userId,
        provider
      ])
    );
    return decryptSecret(this.encryptionKey, row.enc_blob);
  }

  /* ---- usage ledger ---- */

  async recordUsage(input: {
    tenantId: string;
    userId: string;
    provider: string;
    model: string;
    requests: number;
    tokensIn: number;
    tokensOut: number;
    poolMode: boolean;
    providerKeyId?: string | null;
    route: string;
  }): Promise<void> {
    await this.init();
    const day = new Date().toISOString().slice(0, 10);
    await this.scoped(input.tenantId, async (client) => {
      await client.query(
        "insert into " + this.t + "model_usage (id, tenant_id, user_id, provider, model, requests, tokens_in, tokens_out, day, pool_mode, provider_key_id, route) " +
          "values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) " +
          "on conflict (tenant_id, user_id, provider, model, day, pool_mode, route) do update set " +
          "requests = " + this.t + "model_usage.requests + excluded.requests, " +
          "tokens_in = " + this.t + "model_usage.tokens_in + excluded.tokens_in, " +
          "tokens_out = " + this.t + "model_usage.tokens_out + excluded.tokens_out, " +
          "updated_at = now()",
        [
          "use_" + randomUUID(),
          input.tenantId,
          input.userId,
          input.provider,
          input.model,
          input.requests,
          input.tokensIn,
          input.tokensOut,
          day,
          input.poolMode,
          input.providerKeyId ?? null,
          input.route
        ]
      );
    });
  }

  async usage(ctx: SessionContext): Promise<UsageRow[]> {
    await this.init();
    return this.scoped(ctx.tenantId, async (client) => {
      const result = await client.query<{
        provider: string;
        model: string;
        route: string;
        pool_mode: boolean;
        requests: string;
        tokens_in: string;
        tokens_out: string;
        day: string;
      }>(
        "select provider, model, route, pool_mode, requests::text, tokens_in::text, tokens_out::text, day::text from " + this.t + "model_usage " +
          "where tenant_id = $1 and user_id = $2 order by day desc, provider",
        [ctx.tenantId, ctx.userId]
      );
      return result.rows.map((row) => ({
        provider: row.provider,
        model: row.model,
        route: row.route,
        poolMode: row.pool_mode,
        requests: Number(row.requests),
        tokensIn: Number(row.tokens_in),
        tokensOut: Number(row.tokens_out),
        day: row.day
      }));
    });
  }

  /* ---- shared pool (item 4) ---- */

  /**
   * Decrement the global provider bucket and the tenant's carved-out slice in
   * one transaction. Returns {ok:false, reason:'provider'|'tenant'} when either
   * ceiling is hit. Never called while BLUD_MODEL_POOL_ENABLED is false.
   */
  async consumePool(input: {
    provider: string;
    tenantId: string;
    requests: number;
    tokens: number;
    dailyRequests: number;
    dailyTokens: number;
    perTenantDaily: number;
  }): Promise<{ ok: boolean; reason?: "provider" | "tenant" }> {
    await this.init();
    const day = new Date().toISOString().slice(0, 10);
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const tenant = await client.query(
        "insert into " + this.t + "model_pool_tenant (provider, tenant_id, day, requests_used) values ($1, $2, $3, $4) " +
          "on conflict (provider, tenant_id, day) do update set requests_used = " + this.t + "model_pool_tenant.requests_used + excluded.requests_used " +
          "where " + this.t + "model_pool_tenant.requests_used + excluded.requests_used <= $5 returning requests_used",
        [input.provider, input.tenantId, day, input.requests, input.perTenantDaily]
      );
      if ((tenant.rowCount ?? 0) === 0) {
        await client.query("rollback");
        return { ok: false, reason: "tenant" };
      }
      const bucket = await client.query(
        "insert into " + this.t + "model_pool_budget (provider, day, requests_used, tokens_used) values ($1, $2, $3, $4) " +
          "on conflict (provider, day) do update set requests_used = " + this.t + "model_pool_budget.requests_used + excluded.requests_used, tokens_used = " + this.t + "model_pool_budget.tokens_used + excluded.tokens_used " +
          "where " + this.t + "model_pool_budget.requests_used + excluded.requests_used <= $5 and " + this.t + "model_pool_budget.tokens_used + excluded.tokens_used <= $6 returning requests_used",
        [input.provider, day, input.requests, input.tokens, input.dailyRequests, input.dailyTokens]
      );
      if ((bucket.rowCount ?? 0) === 0) {
        await client.query("rollback");
        return { ok: false, reason: "provider" };
      }
      await client.query("commit");
      return { ok: true };
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async poolUsed(provider: string): Promise<{ requests: number; tokens: number }> {
    await this.init();
    const day = new Date().toISOString().slice(0, 10);
    const result = await this.pool.query<{ requests_used: string; tokens_used: string }>(
      "select requests_used::text, tokens_used::text from " + this.t + "model_pool_budget where provider = $1 and day = $2",
      [provider, day]
    );
    const row = result.rows[0];
    return { requests: Number(row?.requests_used ?? 0), tokens: Number(row?.tokens_used ?? 0) };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}