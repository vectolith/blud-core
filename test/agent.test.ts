import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src/core/store.js";
import { ToolRegistry } from "../src/core/tools.js";
import { SkillIndex } from "../src/core/skills.js";
import { ScriptedModel } from "../src/core/model.js";
import { Agent } from "../src/core/agent.js";
import { loadConfig } from "../src/core/config.js";

test("agent runs a full tool loop and records it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-agent-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();

    const tools = new ToolRegistry();
    tools.register({
      name: "double",
      description: "double a number",
      parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
      async run(args) {
        return { value: Number(args.n) * 2 };
      }
    });

    const model = new ScriptedModel([
      { content: "", toolCalls: [{ id: "call_1", name: "double", arguments: "{\"n\":21}" }] },
      { content: "The answer is 42.", toolCalls: [] }
    ]);

    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
    const agent = new Agent({
      config,
      store,
      tools,
      provider: model,
      skills: new SkillIndex([])
    });

    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "double 21", () => undefined);

    const toolResult = events.find((event) => event.type === "tool_result");
    assert.ok(toolResult && toolResult.type === "tool_result");
    assert.equal(toolResult.ok, true);
    assert.match(toolResult.result, /42/);

    const stored = await agent.getSession(session.id);
    assert.ok(stored);
    assert.equal(stored.messages.at(-1)?.content, "The answer is 42.");
    assert.ok(stored.messages.some((message) => message.role === "tool"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unknown tools and bad arguments come back as failed tool results, not crashes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-agent-bad-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    const tools = new ToolRegistry();
    const model = new ScriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "nope", arguments: "{}" }] },
      { content: "done", toolCalls: [] }
    ]);
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
    const agent = new Agent({ config, store, tools, provider: model, skills: new SkillIndex([]) });
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "go", () => undefined);
    const failures = events.filter((event) => event.type === "tool_result" && !event.ok);
    assert.equal(failures.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
