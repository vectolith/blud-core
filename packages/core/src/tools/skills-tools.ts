import { runInSandbox } from "@blud/computer/sandbox.js";
import type { SkillCallContext, SkillRegistry } from "@blud/skills";
import { numberArg, stringArg, type ToolContext, type ToolRegistry } from "../tools.js";

const STATE = "session_state";

interface StateRecord {
  id: string;
  sessionId: string;
  key: string;
  value: unknown;
  updatedAt: string;
}

function stateId(sessionId: string, key: string): string {
  return sessionId + ":" + key;
}

/** Session-scoped scratch: a skill can park a big result and read it next turn. */
export function skillState(store: ToolContext["store"], sessionId: string) {
  return {
    async stash(key: string, value: unknown): Promise<void> {
      await store.put<StateRecord>(STATE, {
        id: stateId(sessionId, key),
        sessionId,
        key,
        value,
        updatedAt: new Date().toISOString()
      });
    },
    async recall(key: string): Promise<unknown> {
      const record = await store.get<StateRecord>(STATE, stateId(sessionId, key));
      return record?.value;
    }
  };
}

async function sessionSkillNames(ctx: ToolContext, explicit?: string[]): Promise<string[]> {
  if (explicit && explicit.length > 0) return explicit;
  if (!ctx.sessionId) return [];
  const session = await ctx.store.get<{ id: string; skills?: string[] }>("sessions", ctx.sessionId);
  return session?.skills ?? [];
}

/**
 * The code path: the model writes one program and calls skill functions as
 * globals inside the sandbox. Only the session's loaded skills appear there.
 *
 * The JSON path stays for small models: call_skill_function takes name + args
 * and runs the handler in-process with the same context.
 */
export function registerSkillTools(registry: ToolRegistry, skills: SkillRegistry): void {
  registry.register({
    name: "run_code",
    description:
      "Write and run JavaScript that calls your loaded skill functions as globals, then returns a value. " +
      "Use console.log for notes; the return value comes back to you. This is the main way to do multi-step work.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript body. Skill functions are async globals; return a value." },
        skills: { type: "array", items: { type: "string" }, description: "Optional skill names to load for this run." },
        timeout_ms: { type: "number" }
      },
      required: ["code"]
    },
    async run(args, ctx) {
      const names = await sessionSkillNames(ctx, Array.isArray(args.skills) ? (args.skills as string[]) : undefined);
      const sessionId = ctx.sessionId ?? "ad-hoc";
      const state = skillState(ctx.store, sessionId);
      const callCtx: SkillCallContext = {
        sessionId,
        workspaceDir: ctx.workspaceDir,
        stash: state.stash,
        recall: state.recall
      };
      const skillGlobals = skills.sandboxGlobals(names, callCtx);
      const globals: Record<string, (...callArgs: unknown[]) => Promise<unknown>> = {
        ...skillGlobals,
        stash: async (key: unknown, value: unknown) => {
          await state.stash(String(key), value);
          return { stored: true, key: String(key) };
        },
        recall: async (key: unknown) => ({ key: String(key), value: await state.recall(String(key)) })
      };
      const result = await runInSandbox({
        code: stringArg(args, "code"),
        functions: globals,
        cwd: ctx.workspaceDir,
        timeoutMs: Math.min(numberArg(args, "timeout_ms", ctx.config.exec.timeoutMs), 120000),
        maxBytes: ctx.config.exec.maxBytes
      });
      return {
        ok: result.ok,
        value: result.value,
        logs: result.logs,
        error: result.error,
        loadedSkills: names,
        availableFunctions: Object.keys(globals),
        durationMs: result.durationMs
      };
    }
  });

  registry.register({
    name: "call_skill_function",
    description: "JSON fallback for small models: call one skill function by name with an arguments object.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" },
        skills: { type: "array", items: { type: "string" } }
      },
      required: ["name"]
    },
    async run(args, ctx) {
      const names = await sessionSkillNames(ctx, Array.isArray(args.skills) ? (args.skills as string[]) : undefined);
      const sessionId = ctx.sessionId ?? "ad-hoc";
      const state = skillState(ctx.store, sessionId);
      const fnName = stringArg(args, "name");
      const globals = skills.sandboxGlobals(names, {
        sessionId,
        workspaceDir: ctx.workspaceDir,
        stash: state.stash,
        recall: state.recall
      });
      const fn = globals[fnName];
      if (!fn) throw new Error("no function " + fnName + " in skills " + (names.join(", ") || "(none)"));
      const payload = args.arguments && typeof args.arguments === "object" ? (args.arguments as Record<string, unknown>) : {};
      return await fn(payload);
    }
  });

  registry.register({
    name: "stash",
    description: "Save a value for this conversation so a later turn (or a skill) can read it.",
    parameters: {
      type: "object",
      properties: { key: { type: "string" }, value: { description: "Any JSON value." } },
      required: ["key"]
    },
    async run(args, ctx) {
      if (!ctx.sessionId) throw new Error("stash needs a session");
      await skillState(ctx.store, ctx.sessionId).stash(stringArg(args, "key"), args.value);
      return { stored: true, key: stringArg(args, "key") };
    }
  });

  registry.register({
    name: "recall",
    description: "Read a value saved with stash in this conversation.",
    parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
    async run(args, ctx) {
      if (!ctx.sessionId) throw new Error("recall needs a session");
      const value = await skillState(ctx.store, ctx.sessionId).recall(stringArg(args, "key"));
      return { key: stringArg(args, "key"), found: value !== undefined, value };
    }
  });
}
