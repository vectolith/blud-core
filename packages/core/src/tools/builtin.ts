import { fetchLimited } from "@blud/computer/http.js";
import { listDir, readTextFile, writeTextFile } from "@blud/computer/fs.js";
import { execCommand } from "@blud/computer/exec.js";
import { numberArg, stringArg, type ToolRegistry } from "../tools.js";
import { mkdir } from "node:fs/promises";

/** Computer tools: shell, files and HTTP, all confined to the agent workspace. */
export function registerComputerTools(registry: ToolRegistry): void {
  registry.register({
    name: "exec",
    description: "Run a shell command in the agent workspace and return stdout, stderr and the exit code.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        timeout_ms: { type: "number", description: "Optional timeout in milliseconds." }
      },
      required: ["command"]
    },
    async run(args, ctx) {
      const command = stringArg(args, "command");
      const timeoutMs = Math.min(numberArg(args, "timeout_ms", ctx.config.exec.timeoutMs), 600000);
      await mkdir(ctx.workspaceDir, { recursive: true });
      const result = await execCommand(command, {
        cwd: ctx.workspaceDir,
        timeoutMs,
        maxBytes: ctx.config.exec.maxBytes
      });
      return {
        code: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
        truncated: result.truncated,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr
      };
    }
  });

  registry.register({
    name: "fs_read",
    description: "Read a text file from the workspace. Paths are relative to the workspace root.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"]
    },
    async run(args, ctx) {
      return readTextFile(ctx.workspaceDir, stringArg(args, "path"), ctx.config.exec.maxBytes);
    }
  });

  registry.register({
    name: "fs_write",
    description: "Create or overwrite a text file in the workspace. Paths are relative to the workspace root.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"]
    },
    async run(args, ctx) {
      return writeTextFile(ctx.workspaceDir, stringArg(args, "path"), stringArg(args, "content", ""));
    }
  });

  registry.register({
    name: "fs_list",
    description: "List a directory in the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory, defaults to the workspace root." } },
      required: []
    },
    async run(args, ctx) {
      return listDir(ctx.workspaceDir, stringArg(args, "path", "."));
    }
  });

  registry.register({
    name: "http_fetch",
    description: "Fetch an http or https URL and return its status and body text (size capped).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "PATCH"] },
        body: { type: "string" },
        headers: { type: "object" }
      },
      required: ["url"]
    },
    async run(args, ctx) {
      const method = stringArg(args, "method", "GET") as "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
      const headers = (args.headers && typeof args.headers === "object" ? args.headers : undefined) as
        | Record<string, string>
        | undefined;
      const result = await fetchLimited(stringArg(args, "url"), {
        timeoutMs: ctx.config.fetch.timeoutMs,
        maxBytes: ctx.config.fetch.maxBytes,
        method,
        headers,
        body: typeof args.body === "string" ? args.body : undefined
      });
      return {
        url: result.url,
        status: result.status,
        contentType: result.contentType,
        truncated: result.truncated,
        bytes: result.bytes,
        text: result.text
      };
    }
  });
}
