import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, FileStore, ToolRegistry, loadConfig, registerSkillTools, type ToolContext } from "@blud/core";
import type { ModelProvider } from "@blud/core/model.js";
import { SkillRegistry, type SkillDefinition } from "@blud/skills";
import { DevHttpTransport } from "@blud/transports";

/** One fake skill: a single function, no platform behind it. */
const echoSkill: SkillDefinition = {
  name: "echo",
  description: "Echo text back, and stash it for the next turn.",
  instructions: "Use echo_back to repeat what the user said.",
  loadWhen: "always",
  functions: [
    {
      name: "echo_back",
      description: "Return the text you were given.",
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async handler(args) {
        return { echoed: String(args.text ?? "") };
      }
    }
  ]
};

/** First turn asks for code, second turn answers with what came back. */
class CodeFirstModel implements ModelProvider {
  readonly name = "code-first-fake";
  private calls = 0;
  async complete(input: { messages: Array<{ role: string; content: string }> }) {
    if (this.calls++ === 0) {
      return {
        content: "",
        toolCalls: [
          {
            id: "call-1",
            name: "run_code",
            arguments: JSON.stringify({
              code: "const r = await echo_back({ text: 'hi' }); await stash('last', r); console.log('ran in sandbox'); return r;"
            })
          }
        ]
      };
    }
    const last = input.messages.at(-1);
    return { content: "done: " + String(last?.content).replace(/\s+/g, " ").slice(0, 120), toolCalls: [] };
  }
}

async function workspace(): Promise<{ dir: string; store: FileStore }> {
  const root = await mkdtemp(join(tmpdir(), "blud-it-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  await mkdir(join(root, "workspace"), { recursive: true });
  return { dir: root, store };
}

test("a message goes in through a transport and a reply comes out", async () => {
  const { dir, store } = await workspace();
  const config = { ...loadConfig({}), dataDir: dir, workspaceDir: join(dir, "workspace") };

  const skills = new SkillRegistry([echoSkill]);
  const tools = new ToolRegistry();
  registerSkillTools(tools, skills);

  const agent = new Agent({ config, store, tools, provider: new CodeFirstModel(), skills });
  const transport = new DevHttpTransport();

  // transport in
  const inbound = await transport.parse(new Headers(), JSON.stringify({ text: "say hi", threadId: "thread-1" }));
  assert.equal(inbound.length, 1);
  const message = inbound[0];

  const session = await agent.sessionFor(message.channel, message.externalId, ["echo"]);
  const events = await agent.run(session.id, message.text, () => undefined);

  // the sandbox ran the code and the skill function was reachable as a global
  const toolResult = events.find((event) => event.type === "tool_result");
  assert.ok(toolResult && toolResult.type === "tool_result");
  assert.equal(toolResult.ok, true);
  assert.match(toolResult.result, /echoed/);
  assert.match(toolResult.result, /ran in sandbox/);

  // transport out
  const reply = events.filter((event) => event.type === "message").at(-1);
  assert.ok(reply && reply.type === "message");
  await transport.send(message.replyTo, reply.message.content);
  assert.equal(transport.lastReply(), reply.message.content);

  // the stash written inside the sandbox is readable on a later turn
  const ctx: ToolContext = { config, store, workspaceDir: config.workspaceDir, sessionId: session.id };
  const recalled = (await tools.call("recall", { key: "last" }, ctx)) as { found: boolean; value: unknown };
  assert.equal(recalled.found, true);
  assert.deepEqual(recalled.value, { echoed: "hi" });
});

test("only the loaded skill's functions reach the sandbox", async () => {
  const { dir, store } = await workspace();
  const config = { ...loadConfig({}), dataDir: dir, workspaceDir: join(dir, "workspace") };

  const other: SkillDefinition = {
    name: "hidden",
    description: "Not loaded for this session.",
    instructions: "",
    loadWhen: "on-request",
    functions: [
      { name: "secret_fn", description: "should not be reachable", schema: {}, async handler() { return "leak"; } }
    ]
  };

  const skills = new SkillRegistry([echoSkill, other]);
  const tools = new ToolRegistry();
  registerSkillTools(tools, skills);

  const ctx: ToolContext = { config, store, workspaceDir: config.workspaceDir, sessionId: "s1" };
  await store.put("sessions", { id: "s1", channel: "dev", skills: ["echo"], createdAt: "", updatedAt: "", messages: [] });

  const result = (await tools.call("run_code", { code: "return typeof secret_fn === 'undefined' ? 'absent' : 'present';" }, ctx)) as {
    ok: boolean;
    value: unknown;
    availableFunctions: string[];
  };
  assert.equal(result.ok, true);
  assert.equal(result.value, "absent");
  assert.deepEqual(result.availableFunctions.sort(), ["echo_back", "recall", "stash"]);
  assert.ok(!result.availableFunctions.includes("secret_fn"));
});

test("listSkills gives routing data only, loadSkills gives the rest", () => {
  const skills = new SkillRegistry([echoSkill]);
  const summary = skills.listSkills()[0];
  assert.deepEqual(Object.keys(summary).sort(), ["description", "loadWhen", "name"]);
  const loaded = skills.loadSkills(["echo"]);
  assert.equal(loaded[0]?.functions.length, 1);
  assert.match(loaded[0]?.instructions ?? "", /echo_back/);
});
