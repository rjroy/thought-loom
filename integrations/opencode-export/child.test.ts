import { expect, test } from "bun:test";
import { checkChildDispatch, childPrefix, matchChild, validateChildMessages, validateChildWire } from "./child";
import { CallOrigins } from "./origin";

const child = () => ({ id: "ses_child", parentID: "ses_parent", agent: "general", location: { directory: "/fixture" } });
const history = () => [{ id: "msg_assistant", type: "assistant", agent: "thoughtloom-weaver", content: [{
  type: "tool", id: "call_owned", name: "subagent",
  state: { status: "completed", input: { agent: "general", prompt: "owned task", description: "fixture" }, metadata: { sessionID: "ses_child", status: "running" } },
}] }];
const messages = () => [{ role: "user", content: [{ type: "text", text: childPrefix + "owned task" }] }];

test("one native occurrence binds exact child identity, selected agent and prompt", () => {
  const binding = matchChild(child(), history(), "/fixture", "general", "thoughtloom-weaver");
  expect(binding.callId).toBe("call_owned");
  expect(() => validateChildMessages(messages(), binding)).not.toThrow();
  expect(() => validateChildWire({ model: "fixture", stream: true, messages: [{ role: "system", content: "system" }, { role: "user", content: childPrefix + "owned task" }] }, binding, "fixture")).not.toThrow();
  expect(() => validateChildWire({ model: "fixture", stream: true, tools: [{ type: "function" }], messages: [{ role: "user", content: childPrefix + "owned task" }] }, binding, "fixture")).toThrow();
  expect(() => validateChildMessages([{ role: "user", content: [{ type: "text", text: childPrefix + "foreign" }] }], binding)).toThrow();
});

test("wrong id, parent, agent, fork, status and ambiguous occurrence fail closed", () => {
  const changed = child(); changed.id = "ses_other";
  expect(() => matchChild(changed, history(), "/fixture", "general", "thoughtloom-weaver")).toThrow();
  expect(() => matchChild(child(), history(), "/fixture", "explore", "thoughtloom-weaver")).toThrow();
  expect(() => matchChild({ ...child(), fork: {} }, history(), "/fixture", "general", "thoughtloom-weaver")).toThrow();
  expect(() => matchChild(child(), history(), "/other", "general", "thoughtloom-weaver")).toThrow();
  expect(() => matchChild(child(), history(), "/fixture", "general", "thoughtloom-evolve")).toThrow();
  const ended = history(); ended[0].content[0].state.metadata.status = "completed";
  expect(() => matchChild(child(), ended, "/fixture", "general", "thoughtloom-weaver")).toThrow();
  const repeated = history(); repeated[0].content.push(structuredClone(repeated[0].content[0]));
  expect(() => matchChild(child(), repeated, "/fixture", "general", "thoughtloom-weaver")).toThrow();
});

test("only a previously granted parent occurrence can bind, and cannot be replayed", () => {
  const binding = matchChild(child(), history(), "/fixture", "general", "thoughtloom-weaver");
  const origins = new CallOrigins();
  expect(() => origins.take(binding.parentId, binding.callId, "subagent")).toThrow();
  origins.bind({ sessionId: "ses_parent", promptId: "msg_owned", requestId: "req_owned", agent: "thoughtloom-weaver" }, [{ id: "call_owned", tool: "subagent" }]);
  expect(() => origins.take("ses_foreign", binding.callId, "subagent")).toThrow();
  expect(origins.take(binding.parentId, binding.callId, "subagent").promptId).toBe("msg_owned");
  expect(() => origins.take(binding.parentId, binding.callId, "subagent")).toThrow();
});

test("sealed, inactive, wrong owner and disabled native dispatch deny child", () => {
  const active = { state: "active", nativeTools: true, tools: ["thoughtloom_search"], promptId: "msg_owned", agent: "thoughtloom-weaver" };
  expect(() => checkChildDispatch(active, "msg_owned", "thoughtloom-weaver")).not.toThrow();
  for (const current of [{ ...active, state: "inactive" }, { ...active, tools: [] }, { ...active, nativeTools: false },
    { ...active, promptId: "msg_foreign" }, { ...active, agent: "thoughtloom-evolve" }]) {
    expect(() => checkChildDispatch(current, "msg_owned", "thoughtloom-weaver")).toThrow();
  }
});
