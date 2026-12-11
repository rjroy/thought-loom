import { createHash } from "node:crypto";
import { isApplicationTool, isNativeTool, isProfile, nativeToolsAllowed, profileAllows } from "./profiles";
import { nativeProjection } from "./native-projection";
import type { readSearchClockCallback } from "./search-clock";

export const hash = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (!obj(a) || !obj(b)) return false;
  const ak = Object.keys(a).sort(), bk = Object.keys(b).sort();
  return equal(ak, bk) && ak.every(k => equal(a[k], b[k]));
};

export type Dispatch = { state: "active"; promptId: string; inputSha256: string; agent: string; tools: string[]; nativeTools?: true };
export type Witness = { messageId: string; toolCallId: string; contentSha256: string };

/** Add trusted clock data to this provider request only, never to native history. */
export function withSearchClock(request: Request, body: unknown, clockContext: ReturnType<typeof readSearchClockCallback>): Request {
  if (!obj(body) || !Array.isArray(body.messages)) throw new Error("Missing authorized Search messages");
  const content = "Thoughtloom Search clock context: requestAnchor is unchanged and anchors relative dates in the original request. "
    + "observedNow describes a reported client sample and daemon timing, not a live client clock or authority to change record timestamps.\n"
    + JSON.stringify({ clockContext });
  const messages = [...body.messages];
  const firstNonSystem = messages.findIndex(message => !obj(message) || message.role !== "system");
  if (firstNonSystem < 0) throw new Error("Missing authorized Search input");
  messages.splice(firstNonSystem, 0, { role: "system", content });
  const headers = new Headers(request.headers);
  for (const name of ["content-length", "transfer-encoding", "content-encoding", "content-md5", "digest", "content-digest", "repr-digest"]) {
    headers.delete(name);
  }
  headers.set("content-type", "application/json");
  return new Request(request, { headers, body: JSON.stringify({ ...body, messages }) });
}

/** Restrict this first wire dialect to plain text and direct function calls. */
export function validateWire(body: unknown, native: unknown, dispatch: Dispatch, model: string, modalities: readonly string[] = ["text"]): Witness[] {
  if (!obj(body) || body.model !== model || body.stream !== true || !Array.isArray(body.messages) || !Array.isArray(native)) throw new Error("Unsupported request");
  if (!isProfile(dispatch.agent)) throw new Error("Invalid dispatch profile");
  const profile = dispatch.agent;
  if (dispatch.tools.some(tool => !profileAllows(profile, tool))
      || (dispatch.nativeTools && !nativeToolsAllowed(profile))) throw new Error("Invalid dispatch profile");
  const users = native.filter(m => obj(m) && m.type === "user");
  if (users.length !== 1 || !obj(users[0]) || users[0].id !== dispatch.promptId || typeof users[0].text !== "string"
      || hash(users[0].text) !== dispatch.inputSha256 || (Array.isArray(users[0].files) && users[0].files.length)
      || (Array.isArray(users[0].agents) && users[0].agents.length) || (Array.isArray(users[0].skills) && users[0].skills.length)) throw new Error("Owned input mismatch");
  const calls = new Map<string, { messageId: string; tool: string; input: unknown; content: string; media: unknown[] }>();
  const texts: string[] = [];
  for (const message of native) {
    if (!obj(message) || message.type !== "assistant") continue;
    if (message.agent !== dispatch.agent || typeof message.id !== "string" || !Array.isArray(message.content)) throw new Error("Foreign assistant");
    for (const part of message.content) {
      if (!obj(part)) throw new Error("Unsupported native content");
      if (part.type === "text" && typeof part.text === "string") { texts.push(part.text); continue; }
      if (part.type === "reasoning") continue;
      if (part.type !== "tool" || typeof part.id !== "string" || typeof part.name !== "string" || calls.has(part.id) || !obj(part.state)) throw new Error("Unsupported native tool");
      if (isApplicationTool(part.name) ? !profileAllows(profile, part.name)
          : !dispatch.nativeTools || !isNativeTool(part.name)) throw new Error("Foreign tool");
      if (isApplicationTool(part.name)) {
        if (part.state.status !== "completed" || !Array.isArray(part.state.content)
            || part.state.content.length !== 1 || !obj(part.state.content[0])
            || part.state.content[0].type !== "text" || typeof part.state.content[0].text !== "string") throw new Error("Unsupported application result");
        calls.set(part.id, { messageId: message.id, tool: part.name, input: part.state.input, content: part.state.content[0].text, media: [] });
      } else {
        const projected = nativeProjection(part.state, modalities);
        calls.set(part.id, { messageId: message.id, tool: part.name, input: part.state.input, content: projected.text, media: projected.media });
      }
    }
  }
  const witnesses: Witness[] = [], seenCalls = new Set<string>(), seenResults = new Set<string>();
  let seenUser = false, textIndex = 0;
  const pendingMedia: unknown[] = [];
  for (const message of body.messages) {
    if (!obj(message) || typeof message.role !== "string") throw new Error("Unsupported message");
    if (message.role === "system") { if (pendingMedia.length || typeof message.content !== "string") throw new Error("Unsupported system"); continue; }
    if (message.role === "user") {
      if (!seenUser && message.content === users[0].text) { seenUser = true; continue; }
      if (!seenUser || !pendingMedia.length || !equal(message.content, pendingMedia)) throw new Error("Foreign user input or media");
      pendingMedia.length = 0; continue;
    }
    if (message.role === "assistant") {
      if (pendingMedia.length) throw new Error("Missing native media");
      if (message.content !== null && message.content !== undefined && message.content !== "") {
        if (typeof message.content !== "string" || !texts.slice(textIndex).includes(message.content)) throw new Error("Foreign assistant text");
        textIndex = texts.indexOf(message.content, textIndex) + 1;
      }
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls)) throw new Error("Unsupported calls");
        for (const call of message.tool_calls) {
          if (!obj(call) || typeof call.id !== "string" || call.type !== "function" || !obj(call.function)
              || typeof call.function.arguments !== "string" || seenCalls.has(call.id)) throw new Error("Invalid call");
          const found = calls.get(call.id);
          if (!found || found.tool !== call.function.name || !equal(found.input, JSON.parse(call.function.arguments))) throw new Error("Foreign call");
          seenCalls.add(call.id);
        }
      }
      continue;
    }
    if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || seenResults.has(message.tool_call_id) || !seenCalls.has(message.tool_call_id)) throw new Error("Invalid result");
      const found = calls.get(message.tool_call_id);
      if (!found || message.content !== found.content) throw new Error("Changed result");
      seenResults.add(message.tool_call_id);
      if (isApplicationTool(found.tool)) witnesses.push({ messageId: found.messageId, toolCallId: message.tool_call_id, contentSha256: hash(found.content) });
      else pendingMedia.push(...found.media);
      continue;
    }
    throw new Error("Unsupported role");
  }
  if (!seenUser || pendingMedia.length || seenCalls.size !== seenResults.size) throw new Error("Incomplete request");
  const tools = body.tools ?? [];
  if (!Array.isArray(tools)) throw new Error("Unsupported tools");
  const names = new Set<string>();
  for (const tool of tools) {
    if (!obj(tool) || tool.type !== "function" || !obj(tool.function) || typeof tool.function.name !== "string"
        || (!(dispatch.tools.includes(tool.function.name)) && !(dispatch.tools.length && dispatch.nativeTools && isNativeTool(tool.function.name)))
        || names.has(tool.function.name)) throw new Error("Forbidden tool");
    names.add(tool.function.name);
  }
  if (dispatch.tools.some(name => !names.has(name))) throw new Error("Incomplete tool catalog");
  return witnesses;
}
