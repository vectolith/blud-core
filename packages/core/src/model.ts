export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Completion {
  content: string;
  toolCalls: ToolCall[];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly name: string;
  complete(request: ModelRequest): Promise<Completion>;
}

/** Deterministic provider for demo and tests: echoes the last user message. */
export class EchoModel implements ModelProvider {
  readonly name = "echo";

  async complete(request: ModelRequest): Promise<Completion> {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const content = last ? last.content : "";
    return { content: "blud echo: " + content, toolCalls: [] };
  }
}

/** Test provider: replays a fixed list of completions in order. */
export class ScriptedModel implements ModelProvider {
  readonly name = "scripted";
  private readonly script: Completion[];

  constructor(script: Completion[]) {
    this.script = [...script];
  }

  async complete(): Promise<Completion> {
    const next = this.script.shift();
    if (!next) return { content: "(scripted responses exhausted)", toolCalls: [] };
    return next;
  }
}

interface WireMessage {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
}

function toWire(message: ChatMessage): WireMessage {
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: message.content.length > 0 ? message.content : null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments }
      }))
    };
  }
  if (message.role === "tool") {
    const wire: WireMessage = { role: "tool", content: message.content, tool_call_id: message.toolCallId ?? "" };
    if (message.name) wire.name = message.name;
    return wire;
  }
  return { role: message.role, content: message.content };
}

export interface OpenAIModelOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
}

/** Any endpoint that speaks OpenAI chat completions: OpenAI, Groq, vLLM, Ollama, OpenRouter. */
export class OpenAICompatibleModel implements ModelProvider {
  readonly name = "openai-compatible";
  private readonly options: OpenAIModelOptions;

  constructor(options: OpenAIModelOptions) {
    this.options = options;
  }

  async complete(request: ModelRequest): Promise<Completion> {
    const body = {
      model: this.options.model,
      messages: request.messages.map(toWire),
      tools: request.tools.map((tool) => ({
        type: "function" as const,
        function: { name: tool.name, description: tool.description, parameters: tool.parameters }
      })),
      tool_choice: "auto",
      max_tokens: this.options.maxTokens
    };

    const response = await fetch(this.options.baseUrl + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + this.options.apiKey
      },
      body: JSON.stringify(body),
      signal: request.signal
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error("model request failed: " + response.status + " " + detail.slice(0, 400));
    }

    const payload = (await response.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: { id: string; function: { name: string; arguments: string } }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const message = payload.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments
    }));

    return {
      content: message?.content ?? "",
      toolCalls,
      usage: payload.usage
        ? { inputTokens: payload.usage.prompt_tokens ?? 0, outputTokens: payload.usage.completion_tokens ?? 0 }
        : undefined
    };
  }
}
