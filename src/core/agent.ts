import type { Config } from "./config.js";
import type { FileStore } from "./store.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import type { ChatMessage, ModelProvider, ToolCall } from "./model.js";
import type { SkillIndex } from "./skills.js";
import { newId, nowIso } from "./ids.js";

export const SESSIONS = "sessions";

export interface SessionRecord {
  id: string;
  channel: string;
  externalId?: string;
  skills: string[];
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export type AgentEvent =
  | { type: "turn_start"; sessionId: string }
  | { type: "message"; sessionId: string; message: ChatMessage }
  | { type: "tool_call"; sessionId: string; id: string; name: string; arguments: string }
  | { type: "tool_result"; sessionId: string; id: string; name: string; ok: boolean; result: string }
  | { type: "turn_end"; sessionId: string; steps: number }
  | { type: "error"; sessionId: string; message: string };

export interface AgentDeps {
  config: Config;
  store: FileStore;
  tools: ToolRegistry;
  provider: ModelProvider;
  skills: SkillIndex;
}

const TOOL_RESULT_CAP = 8000;

function cap(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit) + "\n[truncated " + (text.length - limit) + " chars]";
}

export class Agent {
  private readonly deps: AgentDeps;

  constructor(deps: AgentDeps) {
    this.deps = deps;
  }

  async listSessions(): Promise<SessionRecord[]> {
    const sessions = await this.deps.store.list<SessionRecord>(SESSIONS);
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    return this.deps.store.get<SessionRecord>(SESSIONS, id);
  }

  async createSession(channel: string, externalId?: string, skills: string[] = []): Promise<SessionRecord> {
    const session: SessionRecord = {
      id: newId("sess"),
      channel,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      skills,
      messages: []
    };
    if (externalId) session.externalId = externalId;
    return this.deps.store.put(SESSIONS, session);
  }

  /** Resolve the session bound to a channel thread, creating it on first contact. */
  async sessionFor(channel: string, externalId: string | undefined, skills: string[] = []): Promise<SessionRecord> {
    const sessions = await this.deps.store.list<SessionRecord>(SESSIONS);
    const existing = sessions.find((session) => session.channel === channel && session.externalId === externalId);
    if (existing) return existing;
    return this.createSession(channel, externalId, skills);
  }

  systemPrompt(session: SessionRecord): string {
    const config = this.deps.config;
    const parts = [
      config.agent.identity,
      "",
      "Current time (UTC): " + nowIso(),
      "Workspace directory: " + config.workspaceDir,
      "Session channel: " + session.channel,
      "",
      "Skills available:",
      this.deps.skills.catalog()
    ];

    if (session.skills.length > 0) {
      const activation = this.deps.skills.activation(session.skills);
      if (activation.length > 0) parts.push("", "Active skill instructions:", activation);
    }

    parts.push("", "Tools you can call: " + this.deps.tools.names().join(", ") + ".");
    return parts.join("\n");
  }

  private context(session: SessionRecord): ChatMessage[] {
    const limit = this.deps.config.agent.maxContextMessages;
    const history = session.messages.length > limit ? session.messages.slice(-limit) : session.messages;
    return [{ role: "system", content: this.systemPrompt(session) }, ...history];
  }

  async run(
    sessionId: string,
    text: string,
    emit: (event: AgentEvent) => void,
    options: { signal?: AbortSignal } = {}
  ): Promise<AgentEvent[]> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error("unknown session: " + sessionId);

    const events: AgentEvent[] = [];
    const send = (event: AgentEvent) => {
      events.push(event);
      emit(event);
    };

    const userMessage: ChatMessage = { role: "user", content: text };
    session.messages.push(userMessage);
    send({ type: "message", sessionId, message: userMessage });
    send({ type: "turn_start", sessionId });

    const ctx: ToolContext = {
      workspaceDir: this.deps.config.workspaceDir,
      store: this.deps.store,
      config: this.deps.config,
      sessionId,
      signal: options.signal
    };

    let steps = 0;
    try {
      for (; steps < this.deps.config.agent.maxSteps; steps += 1) {
        const completion = await this.deps.provider.complete({
          messages: this.context(session),
          tools: this.deps.tools.specs(),
          signal: options.signal
        });

        if (completion.toolCalls.length === 0) {
          const assistant: ChatMessage = { role: "assistant", content: completion.content };
          session.messages.push(assistant);
          send({ type: "message", sessionId, message: assistant });
          await this.persist(session);
          send({ type: "turn_end", sessionId, steps: steps + 1 });
          return events;
        }

        const assistant: ChatMessage = {
          role: "assistant",
          content: completion.content,
          toolCalls: completion.toolCalls
        };
        session.messages.push(assistant);
        send({ type: "message", sessionId, message: assistant });

        for (const call of completion.toolCalls) {
          send({ type: "tool_call", sessionId, id: call.id, name: call.name, arguments: call.arguments });
          const outcome = await this.invokeTool(call, ctx);
          send({
            type: "tool_result",
            sessionId,
            id: call.id,
            name: call.name,
            ok: outcome.ok,
            result: outcome.text
          });
          session.messages.push({
            role: "tool",
            content: outcome.text,
            toolCallId: call.id,
            name: call.name
          });
        }
        await this.persist(session);
      }

      const notice: ChatMessage = {
        role: "assistant",
        content: "(stopped after " + this.deps.config.agent.maxSteps + " tool steps to avoid a loop)"
      };
      session.messages.push(notice);
      send({ type: "message", sessionId, message: notice });
      await this.persist(session);
      send({ type: "turn_end", sessionId, steps });
      return events;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send({ type: "error", sessionId, message });
      await this.persist(session);
      return events;
    }
  }

  private async invokeTool(call: ToolCall, ctx: ToolContext): Promise<{ ok: boolean; text: string }> {
    let args: Record<string, unknown> = {};
    if (call.arguments.trim().length > 0) {
      try {
        const parsed = JSON.parse(call.arguments) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          return { ok: false, text: "tool arguments must be a JSON object" };
        }
      } catch (error) {
        return { ok: false, text: "invalid tool arguments JSON: " + (error as Error).message };
      }
    }

    try {
      const result = await this.deps.tools.call(call.name, args, ctx);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      return { ok: true, text: cap(text, TOOL_RESULT_CAP) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, text: "tool failed: " + message };
    }
  }

  private async persist(session: SessionRecord): Promise<void> {
    session.updatedAt = nowIso();
    await this.deps.store.put(SESSIONS, session);
  }
}
