import { readFileSync } from "node:fs";
import { OpenAICompatibleModel, type Completion, type ModelRequest } from "./model.js";
import { BYOK_PROVIDERS, type SessionContext, type TenantService } from "./tenant.js";
import type { Config } from "./config.js";

export type RouteName = "self" | "byok" | "pool";

export interface RoutedCompletion {
  completion: Completion;
  route: RouteName;
  provider: string;
  model: string;
}

export class NoModelKeyError extends Error {
  readonly status = 402;
  readonly code = "no_model_key";
  readonly providers: string[];
  constructor(providers: string[]) {
    super("no_model_key");
    this.providers = providers;
  }
}

export class AllRoutesFailedError extends Error {
  readonly status = 429;
  readonly code = "all_routes_failed";
  constructor(public readonly tried: string[]) {
    super("all model routes failed: " + tried.join(", "));
  }
}

interface BenchSample {
  concurrency?: number;
  p50_ms?: number;
  p95_ms?: number;
  tokens_per_sec?: number;
}

/** Requests per minute derived only from a real bench file; 5/min is the honest default. */
export function derivePerMinute(bench: unknown): { perMinute: number; fromBench: boolean } {
  const rows =
    Array.isArray(bench)
      ? bench
      : ((bench as { results?: unknown; rows?: unknown })?.results ?? (bench as { rows?: unknown })?.rows);
  if (!Array.isArray(rows) || rows.length === 0) return { perMinute: 5, fromBench: false };
  const samples = rows as BenchSample[];
  const low = samples.find((s) => (s.concurrency ?? 1) === 1) ?? samples[0]!;
  const tps = low.tokens_per_sec;
  const p95 = low.p95_ms;
  const AVG_TOKENS = 300;
  let perMinute = 5;
  if (typeof tps === "number" && tps > 0) perMinute = Math.max(1, Math.floor((tps * 60) / AVG_TOKENS));
  if (typeof p95 === "number" && p95 > 0) perMinute = Math.min(perMinute, Math.max(1, Math.floor(60_000 / p95)));
  return { perMinute, fromBench: true };
}

export function loadBenchPerMinute(path: string): { perMinute: number; fromBench: boolean } {
  try {
    const text = readFileSync(path, "utf8");
    return derivePerMinute(JSON.parse(text) as unknown);
  } catch {
    return { perMinute: 5, fromBench: false };
  }
}

interface TenantWindow {
  stamps: number[];
}

/**
 * Deficit round-robin: order contending tenants by how much pool budget they
 * have already consumed today and by their per-tenant cap. Tenants with the
 * most remaining deficit go first, so one heavy user cannot starve the rest.
 */
export function deficitOrder<T extends { tenantId: string; used: number; limit: number }>(tenants: T[]): T[] {
  return [...tenants].sort((a, b) => {
    const remainingA = Math.max(0, a.limit - a.used);
    const remainingB = Math.max(0, b.limit - b.used);
    if (remainingA !== remainingB) return remainingB - remainingA;
    return a.used - b.used;
  });
}

export class ModelRouter {
  private readonly config: Config;
  private readonly tenant: TenantService;
  private readonly log: (message: string) => void;
  private readonly perMinute: number;
  private readonly defaultProvider: string;
  private readonly windows = new Map<string, TenantWindow>();
  private selfDownUntil = 0;

  constructor(deps: {
    config: Config;
    tenant: TenantService;
    log: (message: string) => void;
    benchPath?: string;
  }) {
    this.config = deps.config;
    this.tenant = deps.tenant;
    this.log = deps.log;
    const benchPath = deps.benchPath ?? "bench/results.json";
    const derived = loadBenchPerMinute(benchPath);
    this.perMinute = derived.perMinute;
    this.defaultProvider = deps.config.byok.defaultProvider;
    if (!derived.fromBench) {
      this.log(
        "warning: bench/results.json missing or unreadable; defaulting every tenant to " +
          this.perMinute +
          " req/min. Run bench/self_model.py to publish real limits."
      );
    }
  }

  private takeRateSlot(tenantId: string): boolean {
    const now = Date.now();
    const window = this.windows.get(tenantId) ?? { stamps: [] };
    window.stamps = window.stamps.filter((stamp) => now - stamp < 60_000);
    if (window.stamps.length >= this.perMinute) {
      this.windows.set(tenantId, window);
      return false;
    }
    window.stamps.push(now);
    this.windows.set(tenantId, window);
    return true;
  }

  private selfProvider(): OpenAICompatibleModel | undefined {
    if (!this.config.selfModel.baseUrl) return undefined;
    return new OpenAICompatibleModel({
      baseUrl: this.config.selfModel.baseUrl,
      apiKey: this.config.selfModel.apiKey,
      model: this.config.selfModel.model,
      maxTokens: this.config.model.maxTokens
    });
  }

  private poolKeys(): { provider: string; key: string }[] {
    return this.config.pool.keys
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const index = entry.indexOf(":");
        return { provider: entry.slice(0, index), key: entry.slice(index + 1) };
      })
      .filter((entry) => entry.provider.length > 0 && entry.key.length > 0);
  }

  private providerKeysAvailable(): string[] {
    return Object.keys(BYOK_PROVIDERS);
  }

  private async record(ctx: SessionContext, route: RouteName, provider: string, model: string, completion: Completion): Promise<void> {
    const input = completion.usage?.inputTokens ?? 0;
    const output = completion.usage?.outputTokens ?? 0;
    try {
      await this.tenant.recordUsage({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        provider,
        model,
        requests: 1,
        tokensIn: input,
        tokensOut: output,
        poolMode: route === "pool",
        route
      });
    } catch (error) {
      this.log("usage ledger write failed: " + String(error));
    }
  }

  /**
   * Self-hosted ASH/FYR is the DEFAULT. BYOK is overflow/fallback. The shared
   * pool only runs when the operator turned it on. With none available we fail
   * with no_model_key rather than spend a server key the user did not supply.
   */
  async complete(ctx: SessionContext, request: ModelRequest): Promise<RoutedCompletion> {
    const tried: string[] = [];
    const overQuota = !this.takeRateSlot(ctx.tenantId);

    // 1) Self-hosted endpoint, unless we recently marked it down or over quota.
    if (!overQuota && this.selfProvider() && Date.now() >= this.selfDownUntil) {
      tried.push("self");
      try {
        const completion = await this.selfProvider()!.complete(request);
        await this.record(ctx, "self", "self", this.config.selfModel.model, completion);
        return { completion, route: "self", provider: "self", model: this.config.selfModel.model };
      } catch (error) {
        this.selfDownUntil = Date.now() + 30_000;
        this.log("self model unavailable, falling back to BYOK: " + String(error));
      }
    }

    // 2) The tenant's own key(s), default provider first.
    const available = await this.tenant.listKeys(ctx).catch(() => []);
    const byProvider = new Map(available.map((key) => [key.provider, key]));
    const order = [this.defaultProvider, ...Object.keys(BYOK_PROVIDERS).filter((p) => p !== this.defaultProvider)].filter((p) =>
      byProvider.has(p)
    );
    for (const provider of order) {
      const secret = await this.tenant.decryptKey(ctx.tenantId, ctx.userId, provider);
      if (!secret) continue;
      tried.push("byok:" + provider);
      try {
        const meta = BYOK_PROVIDERS[provider]!;
        const model = new OpenAICompatibleModel({
          baseUrl: meta.baseUrl,
          apiKey: secret,
          model: meta.defaultModel,
          maxTokens: this.config.model.maxTokens
        });
        const completion = await model.complete(request);
        await this.record(ctx, "byok", provider, meta.defaultModel, completion);
        return { completion, route: "byok", provider, model: meta.defaultModel };
      } catch (error) {
        this.log("byok " + provider + " call failed: " + String(error));
      }
    }

    // 3) Shared pool, only when the operator enabled it.
    if (this.config.pool.enabled) {
      const keys = this.poolKeys();
      for (const entry of keys) {
        tried.push("pool:" + entry.provider);
        const gate = await this.tenant.consumePool({
          provider: entry.provider,
          tenantId: ctx.tenantId,
          requests: 1,
          tokens: this.config.model.maxTokens,
          dailyRequests: this.config.pool.dailyRequests,
          dailyTokens: this.config.pool.dailyTokens,
          perTenantDaily: this.config.pool.perTenantDaily
        });
        if (!gate.ok) continue;
        const meta = BYOK_PROVIDERS[entry.provider];
        if (!meta) continue;
        try {
          const completion = await new OpenAICompatibleModel({
            baseUrl: meta.baseUrl,
            apiKey: entry.key,
            model: meta.defaultModel,
            maxTokens: this.config.model.maxTokens
          }).complete(request);
          await this.record(ctx, "pool", entry.provider, meta.defaultModel, completion);
          return { completion, route: "pool", provider: entry.provider, model: meta.defaultModel };
        } catch (error) {
          this.log("pool " + entry.provider + " failed: " + String(error));
        }
      }
    }

    if (tried.length === 0) throw new NoModelKeyError(this.providerKeysAvailable());
    throw new AllRoutesFailedError(tried);
  }
}