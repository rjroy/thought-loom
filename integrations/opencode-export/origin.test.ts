import { expect, test } from "bun:test";
import { ChatCallFrames, CallOrigins, DurableCallIds, readChatResponse } from "./origin";

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const delta = (calls: unknown[]) => ({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: calls } }] });
const call = (index: number, id: string, name: string) => ({ index, id, type: "function", function: { name, arguments: "" } });

test("assembles arbitrarily split SSE frames without interpreting prose", () => {
  const parser = new ChatCallFrames();
  const text = frame({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: '{"id":"fake"}' } }] })
    + frame(delta([call(0, "call_one", "thoughtloom_search")])) + "data: [DONE]\n\n";
  for (const character of text) parser.push(character);
  expect(parser.finish()).toEqual([{ id: "call_one", tool: "thoughtloom_search" }]);
});

test("rejects incomplete, ambiguous, duplicate, and unsupported call frames", () => {
  for (const text of [
    frame(delta([call(0, "same", "thoughtloom_search"), call(1, "same", "thoughtloom_search")])) + "data: [DONE]\n\n",
    frame(delta([call(0, "call_one", "thoughtloom_search")])) ,
    frame({ choices: [{ index: 1, delta: {} }] }) + "data: [DONE]\n\n",
    frame(delta([{ index: 0, id: "call_one", type: "function", function: {} }])) + "data: [DONE]\n\n",
  ]) {
    const parser = new ChatCallFrames();
    expect(() => { parser.push(text); parser.finish(); }).toThrow();
  }
});

test("origin bindings deny duplicates, wrong session or tool, and replay", () => {
  const origins = new CallOrigins();
  const grant = Object.freeze({ sessionId: "ses_a", promptId: "msg_a", requestId: "req_a" });
  origins.bind(grant, [{ id: "call_a", tool: "thoughtloom_search" }]);
  expect(() => origins.bind(grant, [{ id: "call_a", tool: "thoughtloom_search" }])).toThrow();
  expect(() => origins.take("ses_b", "call_a", "thoughtloom_search")).toThrow();
  expect(() => origins.take("ses_a", "call_a", "thoughtloom_read_thought")).toThrow();
  expect(origins.take("ses_a", "call_a", "thoughtloom_search")).toEqual(grant);
  expect(() => origins.take("ses_a", "call_a", "thoughtloom_search")).toThrow();
});

test("assembles fragmented tool names and rejects trailing data", () => {
  const parser = new ChatCallFrames();
  parser.push(frame(delta([{ index: 0, id: "call_a", type: "function", function: { name: "thoughtloom_", arguments: "" } }])));
  parser.push(frame(delta([{ index: 0, function: { name: "search", arguments: "{}" } }])));
  parser.push("data: [DONE]\n\n");
  expect(parser.finish()).toEqual([{ id: "call_a", tool: "thoughtloom_search" }]);
  expect(() => parser.push(frame(delta([])))).toThrow();
});

test("call ids are unique within a session, but independent sessions can use call_0", () => {
  const origins = new CallOrigins();
  const first = { sessionId: "ses_a", promptId: "msg_a", requestId: "req_a" };
  const second = { sessionId: "ses_b", promptId: "msg_b", requestId: "req_b" };
  origins.bind(first, [{ id: "call_0", tool: "thoughtloom_search" }]);
  origins.bind(second, [{ id: "call_0", tool: "thoughtloom_search" }]);
  expect(origins.take("ses_a", "call_0", "thoughtloom_search")).toEqual(first);
  expect(origins.take("ses_b", "call_0", "thoughtloom_search")).toEqual(second);
  expect(() => origins.bind(first, [{ id: "call_b", tool: "thoughtloom_search" }, { id: "call_0", tool: "thoughtloom_search" }])).toThrow();
  expect(() => origins.take("ses_a", "call_b", "thoughtloom_search")).toThrow();
});

test("accepts mixed CRLF/LF SSE frames and JSON null keepalives across chunk boundaries", () => {
  const parser = new ChatCallFrames();
  const input = `data: null\r\n\n${frame(delta([call(0, "call_a", "thoughtloom_search")])).replace(/\r\n\r\n$/, "\n\r\n")}data: [DONE]\r\n\n`;
  for (const character of input) parser.push(character);
  expect(parser.finish()).toEqual([{ id: "call_a", tool: "thoughtloom_search" }]);
});

test("stops reading and cancels a response that stays open after DONE", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: null\n\n${frame(delta([call(0, "call_a", "thoughtloom_search")]))}data: [DONE]\n\n`)); },
    cancel() { cancelled = true; },
  });
  const result = await readChatResponse(stream, 100);
  expect(result.calls).toEqual([{ id: "call_a", tool: "thoughtloom_search" }]);
  expect(cancelled).toBe(true);
});

test("durable call reservations serialize and survive plugin restarts", async () => {
  const data = new Map<string, string[]>();
  const storage = { async get(key: string) { return data.get(key); }, async set(key: string, value: string[]) { data.set(key, value); } };
  const ledger = new DurableCallIds(storage);
  const call = [{ id: "call_0", tool: "thoughtloom_search" }];
  const results = await Promise.allSettled([ledger.reserve("ses_a", call), ledger.reserve("ses_a", call)]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  await expect(new DurableCallIds(storage).reserve("ses_a", call)).rejects.toThrow();
  await expect(new DurableCallIds(storage).reserve("ses_b", call)).resolves.toBeUndefined();
});

test("completed sessions do not exhaust origins while pending calls and durable replay protection survive", async () => {
  const data = new Map<string, string[]>();
  const storage = { async get(key: string) { return data.get(key); }, async set(key: string, value: string[]) { data.set(key, value); } };
  const ledger = new DurableCallIds(storage);
  const origins = new CallOrigins();
  const calls = [{ id: "call_0", tool: "thoughtloom_search" }];
  const pending = { sessionId: "ses_pending", promptId: "msg_pending", requestId: "req_pending" };
  await ledger.reserve(pending.sessionId, calls);
  origins.bind(pending, calls);

  for (let i = 0; i < 1025; i++) {
    const grant = { sessionId: `ses_${i}`, promptId: `msg_${i}`, requestId: `req_${i}` };
    await ledger.reserve(grant.sessionId, calls);
    origins.bind(grant, calls);
    expect(origins.take(grant.sessionId, calls[0].id, calls[0].tool)).toEqual(grant);
  }

  await expect(ledger.reserve("ses_0", calls)).rejects.toThrow();
  expect(() => origins.take("ses_0", calls[0].id, calls[0].tool)).toThrow();
  expect(origins.take(pending.sessionId, calls[0].id, calls[0].tool)).toEqual(pending);
});
