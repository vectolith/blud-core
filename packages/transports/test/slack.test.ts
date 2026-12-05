import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { SlackEventsTransport } from "@blud/transports";

const SECRET = "test-signing-secret";
const BOT_USER = "U0BOT";

function signed(body: string, timestamp = Math.floor(Date.now() / 1000)): Headers {
  const sig = "v0=" + createHmac("sha256", SECRET).update("v0:" + timestamp + ":" + body).digest("hex");
  return new Headers({ "x-slack-request-timestamp": String(timestamp), "x-slack-signature": sig });
}

function transport(now = () => Math.floor(Date.now() / 1000)) {
  return new SlackEventsTransport({ botToken: "xoxb-test", signingSecret: SECRET, botUserId: BOT_USER, now });
}

const mention = (eventId: string, user = "U0HUMAN") =>
  JSON.stringify({
    type: "event_callback",
    event_id: eventId,
    event: { type: "app_mention", user, text: "<@U0BOT> ping", channel: "C0CFWLMSP9V", ts: "1.1" }
  });

test("url_verification is answered with the challenge", async () => {
  const body = JSON.stringify({ type: "url_verification", challenge: "abc123" });
  const t = transport();
  await t.verify(signed(body), body, "https://example.test/api/slack/events");
  assert.deepEqual(t.handshake(body), { challenge: "abc123" });
  assert.deepEqual(await t.parse(new Headers(), body), []);
});

test("a bad signature is rejected", async () => {
  const body = mention("Ev1");
  const headers = new Headers({ "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)), "x-slack-signature": "v0=deadbeef" });
  await assert.rejects(() => transport().verify(headers, body, "https://example.test"), /bad signature/);
});

test("an old timestamp is rejected as a replay", async () => {
  const body = mention("Ev2");
  const old = Math.floor(Date.now() / 1000) - 900;
  await assert.rejects(() => transport().verify(signed(body, old), body, "https://example.test"), /replay window/);
});

test("a duplicate event_id is processed once", async () => {
  const t = transport();
  const body = mention("Ev3");
  assert.equal((await t.parse(new Headers(), body)).length, 1);
  assert.equal((await t.parse(new Headers(), body)).length, 0);
});

test("a message the bot authored is ignored", async () => {
  const t = transport();
  assert.deepEqual(await t.parse(new Headers(), mention("Ev4", BOT_USER)), []);
});

test("bot_id and message subtypes are ignored", async () => {
  const t = transport();
  const botMessage = JSON.stringify({
    type: "event_callback",
    event_id: "Ev5",
    event: { type: "message", bot_id: "B1", text: "hi", channel: "C1", channel_type: "im" }
  });
  const edit = JSON.stringify({
    type: "event_callback",
    event_id: "Ev6",
    event: { type: "message", subtype: "message_changed", text: "hi", channel: "C1", channel_type: "im" }
  });
  assert.deepEqual(await t.parse(new Headers(), botMessage), []);
  assert.deepEqual(await t.parse(new Headers(), edit), []);
});
