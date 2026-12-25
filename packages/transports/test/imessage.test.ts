import assert from "node:assert/strict";
import { test } from "node:test";

import { buildAdapters } from "@blud/transports/adapters.js";

const env = {
  BLUD_IMESSAGE_WEBHOOK_SECRET: "shared-secret",
  BLUD_IMESSAGE_API_KEY_ID: "key-id",
  BLUD_IMESSAGE_API_SECRET: "api-secret",
  BLUD_IMESSAGE_NUMBER: "+15550001111"
};

function headers(map: Record<string, string>): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(map)) h.set(k, v);
  return h;
}

test("imessage webhook rejects a mismatched shared secret", async () => {
  const adapter = buildAdapters(env).get("imessage");
  assert.ok(adapter);
  await assert.rejects(
    adapter.verify(headers({ "sb-webhook-secret": "wrong" }), "{}", "http://localhost/v1/webhooks/imessage"),
    /secret mismatch/
  );
  await assert.rejects(
    adapter.verify(headers({}), "{}", "http://localhost/v1/webhooks/imessage"),
    /secret mismatch/
  );
});

test("imessage webhook accepts the correct shared secret", async () => {
  const adapter = buildAdapters(env).get("imessage");
  assert.ok(adapter);
  await adapter.verify(headers({ "sb-webhook-secret": "shared-secret" }), "{}", "http://localhost/v1/webhooks/imessage");
});

test("imessage inbound normalizes to the ChannelMessage shape", async () => {
  const adapter = buildAdapters(env).get("imessage");
  assert.ok(adapter);
  const body = JSON.stringify({
    content: "hello from imessage",
    is_outbound: false,
    from_number: "+15551234567",
    to_number: "+15550001111",
    message_handle: "abc-123",
    status: "RECEIVED"
  });
  const inbound = await adapter.parse(new Headers(), body);
  assert.equal(inbound.length, 1);
  const message = inbound[0]!;
  assert.equal(message.channel, "imessage");
  assert.equal(message.text, "hello from imessage");
  assert.equal(message.replyTo, "+15551234567");
  assert.equal(message.userId, "+15551234567");
  assert.equal(message.externalId, "imessage:+15551234567");
});

test("imessage ignores outbound echoes and status callbacks", async () => {
  const adapter = buildAdapters(env).get("imessage");
  assert.ok(adapter);
  assert.deepEqual(
    await adapter.parse(new Headers(), JSON.stringify({ content: "sent", is_outbound: true, from_number: "+1" })),
    []
  );
  assert.deepEqual(await adapter.parse(new Headers(), JSON.stringify({ status: "DELIVERED", message_handle: "x" })), []);
});