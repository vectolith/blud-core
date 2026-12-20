import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import pg from "pg";

import { loadConfig } from "../src/core/config.js";
import { decryptSecret, encryptSecret } from "../src/core/crypto.js";
import { deficitOrder, derivePerMinute, ModelRouter, NoModelKeyError } from "../src/core/router.js";
import { TenantService } from "../src/core/tenant.js";

const { Client } = pg;
const url = process.env.BLUD_TEST_DATABASE_URL ?? "";

const SECRET = "AIzaSyTESTKEY0123456789abcdef";

function namespace(): string {
  return "blud_tt_" + randomBytes(4).toString("hex");
}

function tables(prefix: string): string[] {
  return ["users", "tenants", "memberships", "sessions", "provider_keys", "model_usage", "model_pool_budget", "model_pool_tenant", "spaces"].map(
    (table) => prefix + table
  );
}

async function cleanup(prefix: string, role?: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const table of tables(prefix)) await client.query("drop table if exists " + table + " cascade");
    // A plain blud role may lack CREATEROLE on managed clusters; leaking a
    // nologin role is harmless, so never fail the suite on the cleanup step.
    if (role) await client.query("drop role if exists " + role).catch(() => undefined);
  } finally {
    await client.end();
  }
}

// ---- unit tests that need no database ----

describe("tenant crypto", () => {
  it("round trips an encrypted key and never stores plaintext", () => {
    const key = randomBytes(32);
    const blob = encryptSecret(key, SECRET);
    assert.ok(!blob.includes(SECRET));
    assert.notEqual(encryptSecret(key, SECRET), blob, "iv must be fresh per encrypt");
    assert.equal(decryptSecret(key, blob), SECRET);
  });
});

describe("model router limits", () => {
  it("defaults to 5 req/min when no bench file exists", () => {
    const result = derivePerMinute(undefined);
    assert.equal(result.perMinute, 5);
    assert.equal(result.fromBench, false);
  });

  it("derives a per-minute rate from real bench rows", () => {
    const result = derivePerMinute({ results: [{ concurrency: 1, p95_ms: 1000, tokens_per_sec: 15 }] });
    assert.equal(result.fromBench, true);
    assert.ok(result.perMinute >= 1);
  });

  it("deficit round-robin gives a heavy tenant less priority than a light one", () => {
    const ordered = deficitOrder([
      { tenantId: "heavy", used: 9, limit: 10 },
      { tenantId: "light", used: 1, limit: 10 }
    ]);
    assert.deepEqual(
      ordered.map((tenant) => tenant.tenantId),
      ["light", "heavy"]
    );
  });
});

// ---- database-backed tests ----

if (!url) {
  describe("tenant service", () => {
    it("needs BLUD_TEST_DATABASE_URL", { skip: "set BLUD_TEST_DATABASE_URL to run tenant tests" }, () => undefined);
  });
} else {
  describe("tenant service", () => {
    it("signs up, logs in, survives a restart, rejects bad creds, forges and logout", async () => {
      const ns = namespace();
      const prefix = ns + "_";
      const svc = new TenantService({ connectionString: url, namespace: ns });
      await svc.init();
      try {
        const signup = await svc.signup("owner@example.com", "correct horse battery");
        assert.ok(signup.token.length > 20);
        assert.ok(signup.ctx.tenantId.startsWith("tnt_"));

        const bad = await svc.login("owner@example.com", "wrong password");
        assert.equal(bad, null);

        const good = await svc.login("owner@example.com", "correct horse battery");
        assert.ok(good);

        assert.equal(await svc.session("forged.token.that.nobody.issued"), undefined);

        // Session survives a fresh service (process) against the same database.
        await svc.close();
        const again = new TenantService({ connectionString: url, namespace: ns });
        await again.init();
        const restored = await again.session(good!.token);
        assert.equal(restored?.userId, signup.ctx.userId);
        assert.equal(restored?.tenantId, signup.ctx.tenantId);

        await again.logout(good!.token);
        assert.equal(await again.session(good!.token), undefined);
        await again.close();
      } finally {
        await cleanup(prefix);
      }
    });

    it("stores keys encrypted, returns only metadata, and isolates tenants", async () => {
      const ns = namespace();
      const prefix = ns + "_";
      const svc = new TenantService({ connectionString: url, namespace: ns, encryptionSecret: randomBytes(32).toString("base64") });
      await svc.init();
      try {
        const a = await svc.signup("a@example.com", "password123");
        const b = await svc.signup("b@example.com", "password123");

        const logs: string[] = [];
        const original = console.log;
        console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
        try {
          const meta = await svc.putKey(a.ctx, "gemini", SECRET);
          assert.equal(meta.keyLast4, SECRET.slice(-4));
          assert.ok(!JSON.stringify(meta).includes(SECRET));
        } finally {
          console.log = original;
        }

        const listed = await svc.listKeys(a.ctx);
        assert.equal(listed.length, 1);
        assert.ok(!JSON.stringify(listed).includes(SECRET));
        assert.ok(!JSON.stringify(logs).includes(SECRET), "plaintext must never be logged");

        // User B cannot read A's key.
        assert.deepEqual(await svc.listKeys(b.ctx), []);
        assert.equal(await svc.decryptKey(b.ctx.tenantId, b.ctx.userId, "gemini"), undefined);

        // Correct decryption path yields the original only for the owner.
        assert.equal(await svc.decryptKey(a.ctx.tenantId, a.ctx.userId, "gemini"), SECRET);

        const revoked = await svc.revokeKey(a.ctx, "gemini");
        assert.equal(revoked, true);
        assert.equal(await svc.decryptKey(a.ctx.tenantId, a.ctx.userId, "gemini"), undefined);
      } finally {
        await cleanup(prefix);
      }
    });

    it("increments usage atomically under concurrent writes", async () => {
      const ns = namespace();
      const prefix = ns + "_";
      const svc = new TenantService({ connectionString: url, namespace: ns, encryptionSecret: randomBytes(32).toString("base64") });
      await svc.init();
      try {
        const a = await svc.signup("usage@example.com", "password123");
        await Promise.all(
          Array.from({ length: 25 }, () =>
            svc.recordUsage({
              tenantId: a.ctx.tenantId,
              userId: a.ctx.userId,
              provider: "self",
              model: "ash-prime",
              requests: 1,
              tokensIn: 2,
              tokensOut: 3,
              poolMode: false,
              route: "self"
            })
          )
        );
        const rows = await svc.usage(a.ctx);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.requests, 25);
        assert.equal(rows[0]?.tokensIn, 50);
        assert.equal(rows[0]?.route, "self");
      } finally {
        await cleanup(prefix);
      }
    });

    it("returns no_model_key when the tenant has no route", async () => {
      const ns = namespace();
      const prefix = ns + "_";
      const svc = new TenantService({ connectionString: url, namespace: ns, encryptionSecret: randomBytes(32).toString("base64") });
      await svc.init();
      try {
        const a = await svc.signup("none@example.com", "password123");
        const config = loadConfig({});
        config.selfModel.baseUrl = "";
        config.pool.enabled = false;
        const router = new ModelRouter({ config, tenant: svc, log: () => undefined, benchPath: "/nonexistent/results.json" });
        await assert.rejects(
          router.complete(a.ctx, { messages: [{ role: "user", content: "hi" }], tools: [] }),
          (error: unknown) => error instanceof NoModelKeyError && error.code === "no_model_key"
        );
      } finally {
        await cleanup(prefix);
      }
    });

    it("decrements the pool bucket atomically and honors the per-tenant quota", async () => {
      const ns = namespace();
      const prefix = ns + "_";
      const svc = new TenantService({ connectionString: url, namespace: ns, encryptionSecret: randomBytes(32).toString("base64") });
      await svc.init();
      try {
        const a = await svc.signup("pool@example.com", "password123");
        const global = await Promise.all(
          Array.from({ length: 20 }, () =>
            svc.consumePool({
              provider: "groq",
              tenantId: a.ctx.tenantId,
              requests: 1,
              tokens: 1,
              dailyRequests: 10,
              dailyTokens: 10_000,
              perTenantDaily: 10
            })
          )
        );
        assert.equal(global.filter((gate) => gate.ok).length, 10, "global bucket caps at 10");

        const b = await svc.signup("pool2@example.com", "password123");
        const tenantCapped = await Promise.all(
          Array.from({ length: 10 }, () =>
            svc.consumePool({
              provider: "mistral",
              tenantId: b.ctx.tenantId,
              requests: 1,
              tokens: 1,
              dailyRequests: 1000,
              dailyTokens: 1_000_000,
              perTenantDaily: 3
            })
          )
        );
        assert.equal(tenantCapped.filter((gate) => gate.ok).length, 3, "tenant capped at 3");
      } finally {
        await cleanup(prefix);
      }
    });

    it("RLS blocks a query that has no tenant filter", async (t) => {
      const ns = namespace();
      const prefix = ns + "_";
      const role = ns + "_rls";
      const svc = new TenantService({ connectionString: url, namespace: ns, encryptionSecret: randomBytes(32).toString("base64") });
      await svc.init();
      let roleCreated = false;
      try {
        const a = await svc.signup("rls-a@example.com", "password123");
        const b = await svc.signup("rls-b@example.com", "password123");
        await svc.putKey(a.ctx, "gemini", SECRET);
        await svc.putKey(b.ctx, "gemini", "groq-key-0123456789abcdefghij");

        const client = new Client({ connectionString: url });
        await client.connect();
        try {
          // Proving RLS needs a non-owner role. A restricted dev role may lack
          // CREATEROLE; in that case skip EXPLICITLY rather than silently pass.
          try {
            await client.query("create role " + role + " nologin");
            roleCreated = true;
          } catch (error) {
            await client.end();
            t.skip("cannot create a role to test RLS under current DB role: " + (error as Error).message);
            return;
          }
          await client.query("grant " + role + " to current_user").catch(() => undefined);
          await client.query("grant usage on schema public to " + role);
          await client.query("grant select on " + prefix + "provider_keys to " + role);

          await client.query("begin");
          await client.query("set local role " + role);
          await client.query("select set_config('blud.tenant_id', $1, true)", [a.ctx.tenantId]);
          const scoped = await client.query<{ count: string }>("select count(*)::text from " + prefix + "provider_keys");
          assert.equal(scoped.rows[0]?.count, "1", "tenant A sees only its own key");
          await client.query("rollback");

          await client.query("begin");
          await client.query("set local role " + role);
          const unscoped = await client.query<{ count: string }>("select count(*)::text from " + prefix + "provider_keys");
          assert.equal(unscoped.rows[0]?.count, "0", "no tenant setting means no rows");
          await client.query("rollback");
        } finally {
          await client.end();
        }
      } finally {
        await cleanup(prefix, roleCreated ? role : undefined);
      }
    });
  });
}