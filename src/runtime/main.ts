import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../core/config.js";
import { FileStore, type Store } from "../core/store.js";
import { PostgresStore } from "../core/store_pg.js";
import { SkillIndex } from "../core/skills.js";
import { ToolRegistry, stringArg, type Tool } from "../core/tools.js";
import { Scheduler } from "../core/scheduler.js";
import { Agent } from "../core/agent.js";
import { EchoModel, OpenAICompatibleModel, type ModelProvider } from "../core/model.js";
import { newId, nowIso } from "../core/ids.js";
import { ChannelRegistry } from "../channels/registry.js";
import { buildAdapters } from "../channels/adapters.js";
import { registerComputerTools } from "../tools/builtin.js";
import { createRuntimeServer, JOBS, type JobRecord } from "./server.js";
import { TenantService } from "../core/tenant.js";
import { ModelRouter } from "../core/router.js";

/** Minimal .env loader: KEY=value lines, # comments, optional quotes. */
async function loadEnvFile(path: string): Promise<void> {
  const text = await readFile(path, "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

interface MemoryRecord {
  id: string;
  text: string;
  tags: string;
  sessionId: string;
  createdAt: string;
}

const MEMORIES = "memories";

function memoryTools(store: Store): Tool[] {
  return [
    {
      name: "memory_save",
      description: "Persist a durable note (a preference, a decision, a fact) so later turns can recall it.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          tags: { type: "string", description: "Comma separated tags." }
        },
        required: ["text"]
      },
      async run(args, ctx) {
        const record: MemoryRecord = {
          id: newId("mem"),
          text: stringArg(args, "text"),
          tags: stringArg(args, "tags", ""),
          sessionId: ctx.sessionId ?? "",
          createdAt: nowIso()
        };
        await store.put(MEMORIES, record);
        return { saved: record.id };
      }
    },
    {
      name: "memory_search",
      description: "Search saved memories by substring over text and tags.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "number" } },
        required: ["query"]
      },
      async run(args) {
        const query = stringArg(args, "query").toLowerCase();
        const limit = typeof args.limit === "number" ? args.limit : 10;
        const memories = await store.list<MemoryRecord>(MEMORIES);
        return memories
          .filter((memory) => (memory.text + " " + memory.tags).toLowerCase().includes(query))
          .slice(-limit)
          .map((memory) => ({ id: memory.id, text: memory.text, tags: memory.tags, createdAt: memory.createdAt }));
      }
    }
  ];
}

async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  await loadEnvFile(join(root, ".env"));

  const config = loadConfig();
  const log = (message: string) => console.log("[" + new Date().toISOString() + "] " + message);

  await mkdir(config.workspaceDir, { recursive: true });
  await mkdir(config.dataDir, { recursive: true });
  const store: Store =
    config.store.kind === "postgres"
      ? new PostgresStore({
          connectionString: config.store.databaseUrl,
          poolMax: config.store.poolMax,
          namespace: config.store.namespace
        })
      : new FileStore(join(config.dataDir, "store"));
  if (config.store.kind === "postgres" && config.store.databaseUrl.length === 0) {
    throw new Error("BLUD_STORE=postgres needs BLUD_DATABASE_URL (for example postgres://blud:blud@localhost:5432/blud)");
  }
  await store.init();

  const skills = await SkillIndex.load(join(root, "skills"));
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  for (const tool of memoryTools(store)) tools.register(tool);

  const scheduler = new Scheduler({
    onError: (id, error) => log("scheduler " + id + " failed: " + String(error)),
    // Cross-replica singleton: with Postgres this claims a row per (job, minute)
    // so a recurring job fires once, not once per replica.
    lease: {
      claim: (key, owner, leasedUntil) => store.claimLease(key, owner, leasedUntil),
      release: (key, owner) => store.releaseLease(key, owner)
    }
  });

  tools.register({
    name: "schedule_create",
    description: "Create a recurring cron job that runs a prompt on this agent. 5-field cron expression.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        expression: { type: "string", description: "minute hour day-of-month month day-of-week" },
        prompt: { type: "string" }
      },
      required: ["expression", "prompt"]
    },
    async run(args) {
      const expression = stringArg(args, "expression");
      const prompt = stringArg(args, "prompt");
      const job: JobRecord = {
        id: newId("job"),
        name: stringArg(args, "name", "job"),
        expression,
        prompt,
        enabled: true,
        createdAt: nowIso()
      };
      scheduler.schedule(job.id, expression, async () => {
        const session = await agent.sessionFor("cron", job.id, ["computer", "scheduling"]);
        await agent.run(session.id, job.prompt, () => undefined);
        job.lastRunAt = nowIso();
        await store.put(JOBS, job);
      });
      await store.put(JOBS, job);
      return { jobId: job.id, expression };
    }
  });

  const provider: ModelProvider =
    config.model.provider === "echo"
      ? new EchoModel()
      : new OpenAICompatibleModel({
          baseUrl: config.model.baseUrl,
          apiKey: config.model.apiKey,
          model: config.model.model,
          maxTokens: config.model.maxTokens
        });

  const agent = new Agent({ config, store, tools, provider, skills });
  const channels = new ChannelRegistry(store);
  const adapters = buildAdapters(process.env);

  for (const job of await store.list<JobRecord>(JOBS)) {
    if (!job.enabled) continue;
    try {
      scheduler.schedule(job.id, job.expression, async () => {
        const session = await agent.sessionFor("cron", job.id, ["computer", "scheduling"]);
        await agent.run(session.id, job.prompt, () => undefined);
        job.lastRunAt = nowIso();
        await store.put(JOBS, job);
      });
    } catch (error) {
      log("skipping invalid cron job " + job.id + ": " + String(error));
    }
  }
  scheduler.start();

  let tenant: TenantService | undefined;
  let router: ModelRouter | undefined;
  if (config.store.kind === "postgres") {
    if (config.pool.enabled) {
      log(
        "warning: BLUD_MODEL_POOL_ENABLED is on. Free provider tiers are NOT licensed for resale to third parties; only use paid keys with resale terms."
      );
    }
    if (config.byok.enabled && config.byok.encryptionSecret.length === 0) {
      log("warning: BLUD_KEY_ENCRYPTION_SECRET is empty; BYOK keys are encrypted with a zero key. Set a 32-byte base64 secret.");
    }
    tenant = new TenantService({
      connectionString: config.store.databaseUrl,
      namespace: config.store.namespace,
      poolMax: config.store.poolMax,
      encryptionSecret: config.byok.encryptionSecret
    });
    await tenant.init();
    router = new ModelRouter({ config, tenant, log, benchPath: join(root, "bench", "results.json") });
  }

  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels,
    adapters,
    scheduler,
    consoleDir: join(root, "console"),
    log,
    ...(tenant ? { tenant } : {}),
    ...(router ? { router } : {})
  });

  server.listen(config.port, config.host, () => {
    log("blud runtime listening on http://" + config.host + ":" + config.port);
    log("store: " + (config.store.kind === "postgres" ? "postgres (" + config.store.namespace + ")" : "file (" + config.dataDir + ")"));
    log("model: " + provider.name + (provider.name === "echo" ? "" : " (" + config.model.model + ")"));
    log("skills: " + skills.list().map((skill) => skill.name).join(", "));
    log("tools: " + tools.names().join(", "));
    if (config.apiKey.length === 0) log("warning: BLUD_API_KEY is empty, the API is unauthenticated");
  });

  const shutdown = (signal: string) => {
    log("shutting down on " + signal);
    scheduler.stop();
    server.close(async () => {
      await tenant?.close().catch((error) => log("tenant close failed: " + String(error)));
      await store.close().catch((error) => log("store close failed: " + String(error)));
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
