# Blud

Blud is an agent runtime: one process that gives an agent a real Linux
workspace, a tool loop, skills, durable memory and a scheduler, and connects it
to the surfaces people already talk on.

It is closed source. See LICENSE.

## What it is

- Own runtime. Plain Node 22 and TypeScript over node:http. No serverless
  platform, no function runtime, no vendor SDK — the agent loop, HTTP layer,
  streaming, scheduler and store are all in this repo.
- Agent loop. Model-agnostic provider interface; ships an OpenAI-compatible
  provider (OpenAI, Groq, vLLM, Ollama, OpenRouter) and a deterministic echo
  provider for tests.
- Computer. A shell tool, file tools confined to a workspace root, and an HTTP
  fetcher with timeouts and byte caps. Output caps and process-group kills are
  enforced, not optional.
- Skills. Markdown files with front matter. Each declares the tools it unlocks;
  active skills are rendered into the system prompt.
- Channels. Ten surfaces behind one interface: Slack, Google Chat, Discord,
  Microsoft Teams, Web Chat, WhatsApp, API, Twilio, Cron, Linear. Every webhook
  adapter verifies the platform signature before it trusts a byte.
- Scheduler. A real 5-field cron parser and a once-per-minute ticker feeding
  agent turns and API-driven jobs.
- Console. The channel screen ships in console/ and is served by the runtime
  at /.

## Quick start

    npm install
    cp .env.example .env       # set BLUD_API_KEY, and BLUD_MODEL_PROVIDER=echo to try it offline
    npm run build
    npm start                  # http://127.0.0.1:8080

Then:

    curl -s -X POST localhost:8080/v1/chat \
      -H "x-blud-key: your-key" -H 'content-type: application/json' \
      -d '{"text":"hello"}'

## API

All /v1 routes need x-blud-key (or Authorization: Bearer) except
GET /v1/channels.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /healthz | liveness |
| GET | /v1/channels | channel list with enabled flags |
| PATCH | /v1/channels/:id | set enabled: true or false |
| GET | /v1/tools | tool schemas |
| GET | /v1/skills | loaded skills |
| GET, POST | /v1/sessions | list or create sessions |
| GET | /v1/sessions/:id | transcript |
| POST | /v1/sessions/:id/messages | run a turn; Accept: text/event-stream streams events |
| POST | /v1/chat | one-shot turn, returns the reply |
| GET, POST | /v1/jobs | list or create cron jobs |
| DELETE | /v1/jobs/:id | remove a job |
| POST | /v1/webhooks/:channel | platform webhooks |

## Channels

| Channel | Transport | Inbound verification |
| --- | --- | --- |
| Slack | chat-sdk | X-Slack-Signature HMAC-SHA256 + 5 minute timestamp window |
| Google Chat | chat-sdk | Google-signed JWT via oauth2 certs |
| Discord | chat-sdk | Ed25519 X-Signature-Ed25519 over timestamp + body |
| Microsoft Teams | chat-sdk | Bot Framework JWT via OpenID metadata |
| Web Chat | websocket | bearer key |
| WhatsApp | webhook | X-Hub-Signature-256 HMAC-SHA256 |
| API | http | bearer key |
| Twilio | webhook | X-Twilio-Signature HMAC-SHA1 of URL + params |
| Cron | schedule | internal scheduler |
| Linear | webhook | Linear-Signature HMAC-SHA256 |

Channel secrets live in the environment; a channel that is missing its secrets
fails loudly with "channel not configured" instead of accepting unsigned
traffic.

## Layout

    src/core/        config, store, model providers, agent loop, tools, skills, scheduler
    src/computer/    exec, file guard, capped fetch
    src/tools/       built-in tool registrations
    src/channels/    channel types, registry, signature verification, adapters
    src/runtime/     HTTP server and bootstrap
    console/         channel console served at /
    skills/          markdown skills
    test/            node:test suite

## Store

data/store/TABLE/log.jsonl — append-only JSON lines, fsynced per write, indexed
in memory, compactable. Single-node by design; the FileStore interface is the
seam a Postgres implementation would sit behind.

## Tests

    npm test

Covers store durability and compaction, cron parsing and dedupe, exec timeouts
and output caps, workspace path escapes, and a full agent tool loop.
