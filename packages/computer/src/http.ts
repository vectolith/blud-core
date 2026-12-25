export interface FetchOptions {
  timeoutMs: number;
  maxBytes: number;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  headers?: Record<string, string>;
  body?: string;
}

export interface FetchResult {
  url: string;
  status: number;
  contentType: string | null;
  text: string;
  truncated: boolean;
  bytes: number;
}

/** Fetch with a timeout and a hard byte cap so a huge response can't blow up a turn. */
export async function fetchLimited(url: string, options: FetchOptions): Promise<FetchResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("invalid url: " + url);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("only http and https urls are allowed");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();

  try {
    const response = await fetch(parsed, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: "follow"
    });

    const reader = response.body?.getReader();
    let bytes = 0;
    let truncated = false;
    const chunks: Uint8Array[] = [];

    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const room = options.maxBytes - bytes;
        if (room <= 0) {
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        const slice = value.length > room ? value.subarray(0, room) : value;
        chunks.push(slice);
        bytes += slice.length;
        if (value.length > room) {
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    }

    const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
    return {
      url: response.url,
      status: response.status,
      contentType: response.headers.get("content-type"),
      text,
      truncated,
      bytes
    };
  } finally {
    clearTimeout(timer);
  }
}
