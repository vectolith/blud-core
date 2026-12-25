import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Run model-written code in a child process with a named set of functions
 * injected as globals.
 *
 * The child gets no access to the parent's module graph and no inherited
 * environment: it can call the functions it was handed and nothing else.
 * Every call travels as one JSON line each way.
 */

export type SandboxFunction = (...args: unknown[]) => Promise<unknown>;

export interface SandboxOptions {
  code: string;
  /** Globals the code may call. Only these names exist in the sandbox. */
  functions: Record<string, SandboxFunction>;
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Extra env for the child. The parent environment is NOT inherited. */
  env?: Record<string, string>;
}

export interface SandboxResult {
  ok: boolean;
  value?: unknown;
  logs: string[];
  error?: string;
  durationMs: number;
  timedOut: boolean;
}

type Wire = {
  t?: string;
  id?: number;
  name?: string;
  args?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: string;
  logs?: string[];
};

const RUNNER_PATH = fileURLToPath(new URL("./runner.mjs", import.meta.url));

export async function runInSandbox(options: SandboxOptions): Promise<SandboxResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxBytes ?? 262_144;
  const startedAt = Date.now();
  const logs: string[] = [];

  return new Promise<SandboxResult>((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", RUNNER_PATH], {
      cwd: options.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...options.env }
    });

    let settled = false;
    let timedOut = false;
    let stderr = "";
    let buffer = "";
    let stdoutBytes = 0;

    const finish = (value: SandboxResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      resolve(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish({
        ok: false,
        logs,
        error: "sandbox timed out after " + timeoutMs + " ms",
        durationMs: Date.now() - startedAt,
        timedOut: true
      });
    }, timeoutMs);
    timer.unref?.();

    const write = (payload: unknown) => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(payload) + "\n");
    };

    const handle = (line: string) => {
      if (line.trim().length === 0) return;
      let msg: Wire;
      try {
        msg = JSON.parse(line) as Wire;
      } catch {
        return;
      }

      if (msg.t === "call") {
        const fn = msg.name ? options.functions[msg.name] : undefined;
        if (!fn) {
          write({ t: "reply", id: msg.id, ok: false, error: "no such function: " + msg.name });
          return;
        }
        fn(...(Array.isArray(msg.args) ? msg.args : [msg.args]))
          .then((value) => write({ t: "reply", id: msg.id, ok: true, value }))
          .catch((error: Error) => write({ t: "reply", id: msg.id, ok: false, error: error.message }));
        return;
      }

      if (msg.t === "done") {
        if (Array.isArray(msg.logs)) logs.push(...msg.logs);
        finish({
          ok: Boolean(msg.ok),
          ...(msg.ok ? { value: msg.value } : { error: msg.error ?? "sandbox failed" }),
          logs,
          durationMs: Date.now() - startedAt,
          timedOut
        });
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        finish({
          ok: false,
          logs,
          error: "sandbox output exceeded " + maxBytes + " bytes",
          durationMs: Date.now() - startedAt,
          timedOut
        });
        return;
      }
      buffer += chunk.toString("utf8");
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handle(line);
        index = buffer.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });

    child.on("error", (error) => {
      finish({ ok: false, logs, error: "sandbox spawn failed: " + error.message, durationMs: Date.now() - startedAt, timedOut });
    });

    child.on("close", (code) => {
      finish({
        ok: false,
        logs,
        error: stderr.trim() || "sandbox exited with code " + code + " before returning a result",
        durationMs: Date.now() - startedAt,
        timedOut
      });
    });

    write({ code: options.code, names: Object.keys(options.functions) });
  });
}
