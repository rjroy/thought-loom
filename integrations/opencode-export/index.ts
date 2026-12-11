import { Plugin } from "@opencode/plugin";
import { callbackFetch } from "./callback";
import { schemas } from "./profiles";

const readTools = new Set([
  "thoughtloom_search", "thoughtloom_read_thought", "thoughtloom_read_connection", "thoughtloom_read_response",
  "thoughtloom_find_thoughts", "thoughtloom_related_thoughts", "thoughtloom_read_search_conversation",
  "thoughtloom_list_discoveries",
]);
const resultLimit = 1024 * 1024;

async function resultBytes(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!stream) throw new Error("Missing callback result");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 10000);
  try {
    while (true) {
      const item = await reader.read();
      if (timedOut) throw new Error("Callback result timed out");
      if (item.done) break;
      size += item.value.length;
      if (size > resultLimit) throw new Error("Callback result too large");
      chunks.push(item.value);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export default Plugin.define({ id: "thoughtloom-export", async setup(ctx) {
  const { daemonUrl, callbackToken, standaloneToken } = ctx.options;
  if (typeof daemonUrl !== "string" || typeof callbackToken !== "string" || !callbackToken.trim() ||
      (standaloneToken !== undefined && (typeof standaloneToken !== "string" || !standaloneToken.trim() || standaloneToken === callbackToken))) {
    throw new Error("Invalid Thoughtloom plugin options");
  }
  let daemon: URL;
  try { daemon = new URL(daemonUrl); } catch { throw new Error("Invalid Thoughtloom daemon endpoint"); }
  if (!["http:", "https:"].includes(daemon.protocol) || daemon.username || daemon.password || daemon.search || daemon.hash ||
      (daemon.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(daemon.hostname))) {
    throw new Error("Invalid Thoughtloom daemon endpoint");
  }
  const endpoint = new URL("/internal/opencode/v1/session-tool-call", daemon);

  await ctx.tool.transform(editor => {
    for (const [name, schema] of Object.entries(schemas)) editor.add({
      name,
      description: `Thoughtloom: ${name.replace("thoughtloom_", "").replaceAll("_", " ")}`,
      input: schema,
      options: { codemode: false },
      async execute(input, context) {
        const body = { sessionId: context.sessionID, tool: name, arguments: input };
        try {
          let response = await callbackFetch(endpoint, callbackToken, body);
          // A definite denial of a read can be retried with the distinct read-only
          // credential. Never retry an effect or an uncertain transport failure.
          if (response.status === 403 && standaloneToken !== undefined && readTools.has(name)) {
            void response.body?.cancel().catch(() => {});
            response = await callbackFetch(endpoint, standaloneToken, body);
          }
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            throw new Error("Callback denied");
          }
          const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await resultBytes(response.body)));
          if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid callback result");
          const content = "content" in value && typeof value.content === "string" ? value.content : JSON.stringify(value);
          return { content };
        } catch {
          // The host receives no credential, endpoint, private payload, or raw transport error.
          throw new Error("Thoughtloom tool callback failed or was denied");
        }
      },
    });
  });
} });
