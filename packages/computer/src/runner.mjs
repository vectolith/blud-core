// Sandbox child: reads one JSON payload on stdin, runs the code with the
// named functions injected as globals, answers every call over stdout.
import { createInterface } from "node:readline";

const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const pending = new Map();
let nextId = 0;

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.t !== "reply") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(new Error(msg.error || "function failed"));
});

const call = (name, args) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  out({ t: "call", id, name, args });
});

const logs = [];
const capture = (...args) => {
  logs.push(args.map((a) => {
    if (typeof a === "string") return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(" "));
};
const consoleShim = { log: capture, error: capture, warn: capture, info: capture, debug: capture };

let buffer = "";
process.stdin.on("data", (chunk) => {
  if (globalThis.__bludBooted) return;
  buffer += chunk.toString("utf8");
  const nl = buffer.indexOf("\n");
  if (nl === -1) return;
  globalThis.__bludBooted = true;
  const payload = JSON.parse(buffer.slice(0, nl));
  void boot(payload);
});

async function boot(payload) {
  const names = payload.names || [];
  const proxies = names.map((name) => (...args) => call(name, args));
  const body = '"use strict";\nreturn (async () => {\n' + payload.code + '\n})();';
  try {
    const fn = new Function(...names, "console", body);
    const value = await fn(...proxies, consoleShim);
    out({ t: "done", ok: true, value, logs });
  } catch (error) {
    out({ t: "done", ok: false, error: (error && error.message) || String(error), logs });
  }
  process.exit(0);
}
