import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, FileStore, ToolRegistry, loadConfig, registerSkillTools } from "@blud/core";
import type { ModelProvider } from "@blud/core/model.js";
import { SkillRegistry, type SkillDefinition } from "@blud/skills";
import { SlackEventsTransport } from "@blud/transports";

const SECRET = "signing-secret";

const reply: SkillDefinition = {
  name: "reply",
  description: "Compose a reply.",
  instructions: "Call compose(text) to build the answer.",
  loadWhen: "always",
  functions: [
    {
      name: "compose",
      description: "Wrap text into a reply.",
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async handler(args, ctx) {
        await ctx.stash("last-prompt", args.text);
        return "pong: " + String(args.text);
      }
    }
  ]
};

class CodeModel implements ModelProvider {
  readonly name = "code-fake";
  private calls = 0;
  async complete(input: { messages: Array<{ role: string; content: string }> }) {
    if (this.calls++ === 0) {
      return {
        content: "",
        toolCalls: [{ id: "c1", name: "run_code", arguments: JSON.stringify({ code: "return await compose({ text: 'pong' });" }) }]
      };
    }
    return { content: String(input.messages.at(-1)?.content ?? "").match(/pong: \w+/) ? "pong: pong" : "no", toolCalls: [] };
  }
}

test("an app_mention produces a reply through a fake skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-slack-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  await mkdir(join(root, "workspace"), { recursive: true });
  const config = { ...loadConfig({}), dataDir: root, workspaceDir: join(root, "workspace") };

  const skills = new SkillRegistry([reply]);
  const tools = new ToolRegistry();
  registerSkillTools(tools, skills);

  const sent: string[] = [];
  const slack = new SlackEventsTransport({
    botToken: "xoxb-test",
    signingSecret: SECRET,
    botUserId: "U0BOT",
    post: async (_replyTo, text) => {
      sent.push(text);
    }
  });

  const body = JSON.stringify({
    type: "event_callback",
    event_id: "Ev-e2e",
    event: { type: "app_mention", user: "U0HUMAN", text: "<@U0BOT> ping", channel: "C0CFWLMSP9V", ts: "1.1" }
  });
  const ts = Math.floor(Date.now() / 1000);
  const headers = new Headers({
    "x-slack-request-timestamp": String(ts),
    "x-slack-signature": "v0=" + createHmac("sha256", SECRET).update("v0:" + ts + ":" + body).digest("hex")
  });

  await slack.verify(headers, body, "https://example.test/api/slack/events");
  const [message] = await slack.parse(headers, body);
  assert.ok(message);

  const agent = new Agent({ config, store, tools, provider: new CodeModel(), skills });
  const session = await agent.sessionFor(message.channel, message.externalId, ["reply"]);
  const events = await agent.run(session.id, message.text, () => undefined);

  const answer = events.filter((event) => event.type === "message").at(-1);
  assert.ok(answer && answer.type === "message");
  await slack.send(message.replyTo, answer.message.content);
  assert.equal(sent[0], "pong: pong");

  const toolResult = events.find((event) => event.type === "tool_result");
  assert.ok(toolResult && toolResult.type === "tool_result" && toolResult.ok);
  assert.match(toolResult.result, /pong: pong/);
});
