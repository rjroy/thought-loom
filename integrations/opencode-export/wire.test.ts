import { expect, test } from "bun:test";
import { hash, validateWire, type Dispatch } from "./wire";

const dispatch: Dispatch = { state: "active", promptId: "msg_owned", inputSha256: hash("owned"), agent: "thoughtloom-export", tools: ["thoughtloom_search"] };
const native = [
  { type: "user", id: "msg_owned", text: "owned" },
  { type: "assistant", id: "msg_assistant", agent: "thoughtloom-export", content: [
    { type: "tool", id: "call_a", name: "thoughtloom_search", state: { status: "completed", input: { query: "x" }, content: [{ type: "text", text: "result" }] } },
  ] },
];
const body = () => ({ model: "fixture", stream: true, messages: [
  { role: "system", content: "instructions" }, { role: "user", content: "owned" },
  { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "thoughtloom_search", arguments: '{"query":"x"}' } }] },
  { role: "tool", tool_call_id: "call_a", content: "result" },
], tools: [{ type: "function", function: { name: "thoughtloom_search" } }] });

test("wire witnesses only exact native results of the owned prompt", () => {
  expect(validateWire(body(), native, dispatch, "fixture")).toEqual([{ messageId: "msg_assistant", toolCallId: "call_a", contentSha256: hash("result") }]);
});

test("wire rejects changed or foreign context and tool catalog", () => {
  const altered = body(); altered.messages[3].content = "changed";
  const foreign = body(); foreign.messages.push({ role: "user", content: "foreign" });
  const forbidden = body(); forbidden.tools[0].function.name = "shell";
  const wrongCall = body(); wrongCall.messages[2].tool_calls![0].function.arguments = '{"query":"other"}';
  for (const request of [altered, foreign, forbidden, wrongCall]) expect(() => validateWire(request, native, dispatch, "fixture")).toThrow();
  expect(() => validateWire(body(), [...native, { type: "user", id: "foreign", text: "other" }], dispatch, "fixture")).toThrow();
});

test("writing profiles accept exact native tool occurrences without granting daemon witnesses", () => {
  const request = body();
  const job: Dispatch = { ...dispatch, agent: "thoughtloom-weaver", nativeTools: true };
  const history = structuredClone(native);
  history[1].agent = "thoughtloom-weaver";
  history[1].content!.push({ type: "tool", id: "call_shell", name: "shell", state: { status: "completed", input: { query: "x" }, content: [{ type: "text", text: "shell-result" }] } });
  request.messages[2].tool_calls!.push({ id: "call_shell", type: "function", function: { name: "shell", arguments: '{"query":"x"}' } });
  request.messages.push({ role: "tool", tool_call_id: "call_shell", content: "shell-result" });
  request.tools.push({ type: "function", function: { name: "shell" } });
  expect(validateWire(request, history, job, "fixture")).toEqual([{ messageId: "msg_assistant", toolCallId: "call_a", contentSha256: hash("result") }]);
  const changed = structuredClone(request);
  changed.messages[4].content = "forged";
  expect(() => validateWire(changed, history, job, "fixture")).toThrow();
  expect(() => validateWire(request, history, { ...job, nativeTools: undefined }, "fixture")).toThrow();
  expect(() => validateWire(request, history, { ...job, agent: "thoughtloom-search" }, "fixture")).toThrow();
  const closing = structuredClone(request);
  closing.tools = [];
  expect(validateWire(closing, history, { ...job, tools: [] }, "fixture")).toEqual([{ messageId: "msg_assistant", toolCallId: "call_a", contentSha256: hash("result") }]);
  closing.tools = [{ type: "function", function: { name: "shell" } }];
  expect(() => validateWire(closing, history, { ...job, tools: [] }, "fixture")).toThrow();
  closing.tools = [{ type: "function", function: { name: "thoughtloom_search" } }];
  expect(() => validateWire(closing, history, { ...job, tools: [] }, "fixture")).toThrow();
});

test("native errors and multipart media match the pinned Chat projection, never application witnesses", () => {
  const job: Dispatch = { ...dispatch, agent: "thoughtloom-weaver", nativeTools: true };
  const call = (id: string, input: string) => ({ id, type: "function", function: { name: "read", arguments: JSON.stringify({ value: input }) } });
  const image = "data:image/png;base64,QUJD", pdf = "data:application/pdf;base64,REVG";
  const history = [
    { type: "user", id: "msg_owned", text: "owned" },
    { type: "assistant", id: "msg_native", agent: "thoughtloom-weaver", content: [
      { type: "tool", id: "err", name: "read", state: { status: "error", input: { value: "err" }, error: { type: "unknown", message: "failed" } } },
      { type: "tool", id: "img", name: "read", state: { status: "completed", input: { value: "img" }, content: [{ type: "text", text: "first" }, { type: "file", uri: image, mime: "image/png" }, { type: "text", text: "second" }] } },
      { type: "tool", id: "pdf", name: "read", state: { status: "completed", input: { value: "pdf" }, content: [{ type: "file", uri: pdf, mime: "application/pdf", name: "owned.pdf" }] } },
    ] },
  ];
  const request = { model: "fixture", stream: true, tools: [{ type: "function", function: { name: "thoughtloom_search" } }, { type: "function", function: { name: "read" } }],
    messages: [
      { role: "user", content: "owned" },
      { role: "assistant", content: null, tool_calls: [call("err", "err"), call("img", "img"), call("pdf", "pdf")] },
      { role: "tool", tool_call_id: "err", content: '{"error":{"type":"unknown","message":"failed"},"content":[]}' },
      { role: "tool", tool_call_id: "img", content: "first\nsecond" },
      { role: "tool", tool_call_id: "pdf", content: "" },
      { role: "user", content: [{ type: "image_url", image_url: { url: image } }, { type: "file", file: { filename: "owned.pdf", file_data: pdf } }] },
    ] };
  expect(validateWire(request, history, job, "fixture", ["text", "image", "pdf"])).toEqual([]);
  expect(() => validateWire(request, history, job, "fixture", ["text"])).toThrow();
  const tampered = structuredClone(request);
  tampered.messages[5].content = [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "file", file: { filename: "owned.pdf", file_data: pdf } }];
  expect(() => validateWire(tampered, history, job, "fixture", ["text", "image", "pdf"])).toThrow();
  const forgedError = structuredClone(request); forgedError.messages[2].content = "failed";
  expect(() => validateWire(forgedError, history, job, "fixture", ["text", "image", "pdf"])).toThrow();
  const reordered = structuredClone(request); reordered.messages[5].content.reverse();
  expect(() => validateWire(reordered, history, job, "fixture", ["text", "image", "pdf"])).toThrow();
});
