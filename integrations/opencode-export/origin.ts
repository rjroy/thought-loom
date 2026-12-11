/** The supported provider dialect is OpenAI Chat Completions streaming SSE. */
type Grant = Readonly<{ sessionId: string; promptId: string; requestId: string; agent?: string }>;
type Call = Readonly<{ id: string; tool: string }>;
const MAX_FRAME = 256 * 1024;
const MAX_RESPONSE = 4 * 1024 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,256}$/;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Parses only structural SSE data. This is not an assistant-text command parser. */
export class ChatCallFrames {
  private pending = "";
  private size = 0;
  private done = false;
  private calls = new Map<number, { id?: string; name: string }>();
  get complete(): boolean { return this.done; }

  push(chunk: string): void {
    this.size += new TextEncoder().encode(chunk).length;
    if (this.size > MAX_RESPONSE) throw new Error("Provider response too large");
    this.pending += chunk;
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(this.pending);
      if (!boundary || boundary.index === undefined) break;
      const frame = this.pending.slice(0, boundary.index);
      this.pending = this.pending.slice(boundary.index + boundary[0].length);
      if (frame.length > MAX_FRAME) throw new Error("Provider frame too large");
      this.frame(frame);
    }
    if (this.pending.length > MAX_FRAME) throw new Error("Provider frame too large");
  }

  private frame(frame: string): void {
    const data = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    if (this.done) throw new Error("Data after stream end");
    if (data === "[DONE]") { this.done = true; return; }
    const value: unknown = JSON.parse(data);
    if (value === null) return;
    if (!object(value) || value.object !== "chat.completion.chunk" || !Array.isArray(value.choices)) throw new Error("Unsupported provider frame");
    for (const choice of value.choices) {
      if (!object(choice) || choice.index !== 0 || !object(choice.delta)) throw new Error("Unsupported provider choice");
      const calls = choice.delta.tool_calls;
      if (calls === undefined) continue;
      if (!Array.isArray(calls)) throw new Error("Invalid tool calls");
      for (const item of calls) {
        if (!object(item) || !Number.isSafeInteger(item.index) || typeof item.index !== "number" || item.index < 0 || item.index > 127) throw new Error("Invalid call index");
        const existing = this.calls.get(item.index) ?? { name: "" };
        if (item.id !== undefined) {
          if (existing.id !== undefined || typeof item.id !== "string" || !identifier.test(item.id)) throw new Error("Invalid call identity");
          existing.id = item.id;
        }
        if (item.type !== undefined && item.type !== "function") throw new Error("Unsupported call type");
        if (item.function !== undefined) {
          if (!object(item.function)) throw new Error("Invalid function");
          if (item.function.name !== undefined) {
            if (typeof item.function.name !== "string") throw new Error("Invalid function name");
            existing.name += item.function.name;
            if (existing.name.length > 256) throw new Error("Invalid function name");
          }
        }
        this.calls.set(item.index, existing);
      }
    }
  }

  finish(): Call[] {
    if (!this.done || this.pending.trim()) throw new Error("Incomplete provider stream");
    const ids = new Set<string>();
    return [...this.calls.values()].map(call => {
      if (!call.id || !identifier.test(call.name) || ids.has(call.id)) throw new Error("Invalid or duplicate call");
      ids.add(call.id);
      return { id: call.id, tool: call.name };
    });
  }
}

/** Read through the terminal SSE frame, even if the HTTP peer keeps the connection open. */
export async function readChatResponse(stream: ReadableStream<Uint8Array> | null, timeoutMs = 120000): Promise<{ bytes: Uint8Array; calls: Call[] }> {
  if (!stream) throw new Error("Missing provider stream");
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true }), parser = new ChatCallFrames();
  const chunks: Uint8Array[] = [];
  let size = 0, timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, timeoutMs);
  try {
    while (!parser.complete) {
      const item = await reader.read();
      if (timedOut) throw new Error("Provider stream timeout");
      if (item.done) throw new Error("Incomplete provider stream");
      size += item.value.byteLength;
      if (size > MAX_RESPONSE) throw new Error("Provider response too large");
      chunks.push(item.value);
      parser.push(decoder.decode(item.value, { stream: true }));
    }
    parser.push(decoder.decode());
    const calls = parser.finish();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { bytes, calls };
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Persist IDs before exposing a response, including across plugin restarts.
 * The guarded installation must run one plugin process for this namespace. */
export class DurableCallIds {
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: string[]): Promise<void>;
  }) {}

  reserve(sessionId: string, calls: readonly Call[]): Promise<void> {
    const task = this.queue.then(async () => {
      if (!calls.length) return;
      const key = `calls/${sessionId}`;
      const stored = await this.storage.get(key);
      if (stored !== undefined && (!Array.isArray(stored) || !stored.every(id => typeof id === "string" && identifier.test(id))
          || new Set(stored).size !== stored.length)) throw new Error("Invalid durable call ledger");
      const previous: string[] = stored === undefined ? [] : stored as string[];
      const ids = calls.map(call => call.id);
      if (previous.length + ids.length > 4096 || ids.some(id => !identifier.test(id) || previous.includes(id))
          || new Set(ids).size !== ids.length) throw new Error("Duplicate or excessive call identity");
      await this.storage.set(key, [...previous, ...ids]);
    });
    this.queue = task.catch(() => {});
    return task;
  }
}

type OriginSession = {
  calls: Map<string, { grant: Grant; tool: string } | null>;
  pending: number;
};

/** Keep tombstones until capacity requires reclaiming a fully consumed session.
 * Durable reservation before bind protects against reuse after reclamation. */
export class CallOrigins {
  private sessions = new Map<string, OriginSession>();
  private static readonly MAX_SESSIONS = 1024;
  private static readonly MAX_CALLS_PER_SESSION = 4096;

  bind(grant: Grant, calls: readonly Call[]): void {
    if (!calls.length) return;
    let session = this.sessions.get(grant.sessionId);
    if ((session?.calls.size ?? 0) + calls.length > CallOrigins.MAX_CALLS_PER_SESSION) throw new Error("Origin call limit");
    const ids = new Set<string>();
    for (const call of calls) {
      if (!identifier.test(call.id) || !identifier.test(call.tool) || session?.calls.has(call.id) || ids.has(call.id)) throw new Error("Duplicate or invalid call origin");
      ids.add(call.id);
    }
    if (!session) {
      if (this.sessions.size >= CallOrigins.MAX_SESSIONS) {
        for (const [sessionId, candidate] of this.sessions) {
          if (candidate.pending !== 0) continue;
          this.sessions.delete(sessionId);
          break;
        }
        if (this.sessions.size >= CallOrigins.MAX_SESSIONS) throw new Error("Origin session limit");
      }
      session = { calls: new Map(), pending: 0 };
      this.sessions.set(grant.sessionId, session);
    }
    for (const call of calls) session.calls.set(call.id, { grant: Object.freeze({ ...grant }), tool: call.tool });
    session.pending += calls.length;
  }

  take(sessionId: string, id: string, tool: string): Grant {
    const session = this.sessions.get(sessionId);
    const entry = session?.calls.get(id);
    if (!entry || entry.tool !== tool || !session) throw new Error("Call origin unavailable");
    session.calls.set(id, null);
    session.pending--;
    return entry.grant;
  }
}
