import { resolve } from "node:path";

export interface ModelConfig {
  provider: "openai" | "echo";
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

export interface AgentConfig {
  identity: string;
  maxSteps: number;
  maxContextMessages: number;
}

export interface ExecConfig {
  timeoutMs: number;
  maxBytes: number;
}

export interface FetchConfig {
  timeoutMs: number;
  maxBytes: number;
}

export type StoreKind = "file" | "postgres";

export interface StoreConfig {
  kind: StoreKind;
  /** Required when kind is postgres. */
  databaseUrl: string;
  poolMax: number;
  /** Schema namespace for Postgres tables. */
  namespace: string;
}

export interface ByokConfig {
  enabled: boolean;
  defaultProvider: string;
  /** 32-byte base64 key used for AES-256-GCM at rest. Required in production. */
  encryptionSecret: string;
}

export interface PoolConfig {
  enabled: boolean;
  /** provider:key entries, comma separated. */
  keys: string;
  dailyRequests: number;
  dailyTokens: number;
  perTenantDaily: number;
}

export interface SelfModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  workspaceDir: string;
  apiKey: string;
  model: ModelConfig;
  agent: AgentConfig;
  exec: ExecConfig;
  fetch: FetchConfig;
  store: StoreConfig;
  byok: ByokConfig;
  pool: PoolConfig;
  selfModel: SelfModelConfig;
  env: Record<string, string | undefined>;
}

function int(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DEFAULT_IDENTITY = [
  "You are Blud, an agent that gets things done rather than describing them.",
  "You have a real Linux workspace, shell access, file tools, an HTTP fetcher and a scheduler.",
  "Be concise and concrete. Never claim an action succeeded unless a tool result says it did.",
  "Reply in plain text. No markdown headings, no tables."
].join(" ");

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const provider = env.BLUD_MODEL_PROVIDER === "echo" ? "echo" : "openai";
  const kind: StoreKind = env.BLUD_STORE === "postgres" ? "postgres" : "file";

  const config: Config = {
    host: env.BLUD_HOST ?? "127.0.0.1",
    port: int(env.BLUD_PORT, 8080),
    dataDir: resolve(env.BLUD_DATA_DIR ?? "./data"),
    workspaceDir: resolve(env.BLUD_WORKSPACE_DIR ?? "./workspace"),
    apiKey: env.BLUD_API_KEY ?? "",
    model: {
      provider,
      baseUrl: (env.BLUD_MODEL_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
      apiKey: env.BLUD_MODEL_API_KEY ?? "",
      model: env.BLUD_MODEL ?? "gpt-4o-mini",
      maxTokens: int(env.BLUD_MODEL_MAX_TOKENS, 1200)
    },
    agent: {
      identity: env.BLUD_IDENTITY ?? DEFAULT_IDENTITY,
      maxSteps: int(env.BLUD_MAX_STEPS, 8),
      maxContextMessages: int(env.BLUD_MAX_CONTEXT_MESSAGES, 40)
    },
    exec: {
      timeoutMs: int(env.BLUD_EXEC_TIMEOUT_MS, 60000),
      maxBytes: int(env.BLUD_EXEC_MAX_BYTES, 262144)
    },
    fetch: {
      timeoutMs: int(env.BLUD_FETCH_TIMEOUT_MS, 20000),
      maxBytes: int(env.BLUD_FETCH_MAX_BYTES, 1048576)
    },
    store: {
      kind,
      databaseUrl: env.BLUD_DATABASE_URL ?? "",
      poolMax: int(env.BLUD_DB_POOL_MAX, 10),
      namespace: env.BLUD_DB_NAMESPACE ?? "blud"
    },
    byok: {
      enabled: env.BLUD_BYOK_ENABLED !== "false",
      defaultProvider: env.BLUD_BYOK_DEFAULT_PROVIDER ?? "gemini",
      encryptionSecret: env.BLUD_KEY_ENCRYPTION_SECRET ?? ""
    },
    pool: {
      enabled: env.BLUD_MODEL_POOL_ENABLED === "true",
      keys: env.BLUD_MODEL_POOL_KEYS ?? "",
      dailyRequests: int(env.BLUD_MODEL_POOL_DAILY_REQUESTS, 1000),
      dailyTokens: int(env.BLUD_MODEL_POOL_DAILY_TOKENS, 2_000_000),
      perTenantDaily: int(env.BLUD_MODEL_POOL_PER_TENANT_DAILY, 50)
    },
    selfModel: {
      baseUrl: (env.BLUD_SELF_MODEL_BASE_URL ?? "").replace(/[/]+$/, ""),
      apiKey: env.BLUD_SELF_MODEL_API_KEY ?? "",
      model: env.BLUD_SELF_MODEL_ID ?? "ash-prime"
    },
    env
  };

  if (process.env.NODE_ENV === "production" && config.byok.enabled && config.byok.encryptionSecret.length === 0) {
    throw new Error("BLUD_KEY_ENCRYPTION_SECRET is required in production when BYOK is enabled");
  }
  return config;
}
