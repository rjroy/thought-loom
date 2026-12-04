import { describe, expect, test } from "bun:test";
import { correlateContextualExportHistory, correlateHistory, type ContextualExportReceipt } from "../src/agent/history";
import { createPublicContextualHistoryReader } from "../src/agent/opencode-client";
import type { NativeMessage, PersistedPrompt } from "../src/agent/opencode-adapter";

const sessionId = "export-session";
const prompt: PersistedPrompt = { promptId: "owned-input", input: "Prepare a report" };
const names = {
  search: "thoughtloom_search", readThought: "thoughtloom_read_thought",
  readConnection: "thoughtloom_read_connection", readResponse: "thoughtloom_read_response",
  submit_report: "thoughtloom_submit_report",
} as const;
const readReceipt: ContextualExportReceipt = { assistantMessageId: "read-assistant", callId: "read-call", capability: "readThought" };
const reportReceipt: ContextualExportReceipt = { assistantMessageId: "report-assistant", callId: "report-call", capability: "submit_report" };
const user: NativeMessage = { id: prompt.promptId, type: "user", text: prompt.input, time: { created: 1 } };
const read: NativeMessage = {
  id: "read-assistant", type: "assistant", time: { created: 2, completed: 3 }, content: [], finish: "tool-calls",
  hasTools: true, tools: [{ callId: "read-call", name: names.readThought, status: "completed" }],
};
const report: NativeMessage = {
  id: "report-assistant", type: "assistant", time: { created: 4, completed: 5 }, content: [], finish: "tool-calls",
  hasTools: true, tools: [{ callId: "report-call", name: names.submit_report, status: "completed" }],
};
const final: NativeMessage = { id: "final", type: "assistant", time: { created: 6, completed: 7 }, content: [], finish: "stop" };
const idle: NativeMessage = { id: "idle", type: "idle", time: { created: 8 }, outcome: "succeeded" };
const messages = [user, read, report, final, idle] as const;
const base = { sessionId, prompt, names, receipts: [readReceipt, reportReceipt], messages, inbox: [], active: {} };
const observe = (overrides: Partial<Parameters<typeof correlateContextualExportHistory>[0]> = {}) =>
  correlateContextualExportHistory({ ...base, ...overrides });

describe("contextual Export native history", () => {
  test("owned completed read and staged report finish at a silent successful stop", () => {
    expect(observe()).toEqual({ state: "completed", report: reportReceipt });
  });

  test("legacy restricted observation still quarantines the same tool transcript", () => {
    expect(correlateHistory(sessionId, [prompt], messages, [], {})).toEqual({ state: "quarantined" });
  });

  test("final prose cannot substitute for a staged report", () => {
    const prose: NativeMessage = { ...final, content: [{ type: "text", text: "A report without a staged submission" }] };
    expect(observe({ messages: [user, read, prose, idle], receipts: [readReceipt] })).toEqual({ state: "invalid" });
    expect(observe({ receipts: [readReceipt] })).toEqual({ state: "quarantined" });
  });

  test("foreign input is quarantined", () => {
    const foreign: NativeMessage = { id: "foreign", type: "user", text: "different input", time: { created: 2 } };
    expect(observe({ messages: [user, foreign, read, report, final, idle] })).toEqual({ state: "quarantined" });
  });

  test("unknown, mismatched and duplicate occurrences cannot gain authority", () => {
    const incorrectCall: NativeMessage = { ...report, tools: [{ callId: "other-call", name: names.submit_report, status: "completed" }] };
    const incorrectName: NativeMessage = { ...report, tools: [{ callId: "report-call", name: "unapproved_tool", status: "completed" }] };
    const duplicateCall: NativeMessage = { ...report, tools: [
      { callId: "report-call", name: names.submit_report, status: "completed" },
      { callId: "report-call", name: names.submit_report, status: "completed" },
    ] };
    for (const altered of [incorrectCall, incorrectName, duplicateCall]) {
      expect(observe({ messages: [user, read, altered, final, idle] })).toEqual({ state: "quarantined" });
    }
    expect(observe({ receipts: [readReceipt, { ...reportReceipt, assistantMessageId: "other-assistant" }] })).toEqual({ state: "quarantined" });
    expect(observe({ receipts: [readReceipt, reportReceipt, reportReceipt] })).toEqual({ state: "quarantined" });
    expect(observe({ receipts: [readReceipt, reportReceipt, { ...readReceipt, callId: "unobserved" }] })).toEqual({ state: "uncertain" });
  });

  test("missing facts, unfinished or failed tools and failed execution never publish", () => {
    const missing: NativeMessage = { ...report, tools: undefined };
    const running: NativeMessage = { ...report, tools: [{ callId: "report-call", name: names.submit_report, status: "running" }] };
    const failed: NativeMessage = { ...report, tools: [{ callId: "report-call", name: names.submit_report, status: "error" }] };
    expect(observe({ messages: [user, read, missing, final, idle] })).toEqual({ state: "uncertain" });
    expect(observe({ messages: [user, read, running, final, idle] })).toEqual({ state: "uncertain" });
    expect(observe({ messages: [user, read, failed, final, idle] })).toEqual({ state: "invalid" });
    expect(observe({ messages: [user, read, report, final, { ...idle, outcome: "failed" }] })).toEqual({ state: "invalid" });
    expect(observe({ active: { [sessionId]: {} } })).toEqual({ state: "running" });
  });

  test("a tool error without an owned idle boundary remains unresolved", () => {
    const failed: NativeMessage = { ...report, tools: [{ callId: "report-call", name: names.submit_report, status: "error" }] };
    expect(observe({ messages: [user, read, failed] })).toEqual({ state: "uncertain" });
  });

  test("an unfinished earlier occurrence does not conceal a definite later name conflict", () => {
    const unfinished: NativeMessage = { ...read, tools: [{ callId: "read-call", name: names.readThought, status: "running" }] };
    const wrongName: NativeMessage = { ...report, tools: [{ callId: "report-call", name: "unapproved_tool", status: "completed" }] };
    expect(observe({ messages: [user, unfinished, wrongName] })).toEqual({ state: "quarantined" });
  });

  test("an absent receipt during active execution is not treated as a conflict", () => {
    const result = observe({ messages: [user, read, report], receipts: [readReceipt], active: { [sessionId]: {} } });
    expect(["running", "uncertain"]).toContain(result.state);
  });

  test("parallel call listing order is not durable commitment order", () => {
    // The trusted staged receipt seals successful prior read commitment. The host's
    // content array order does not prove which concurrently invoked callback committed first.
    const parallelRead: ContextualExportReceipt = { ...readReceipt, assistantMessageId: "parallel" };
    const parallelReport: ContextualExportReceipt = { ...reportReceipt, assistantMessageId: "parallel" };
    const parallel: NativeMessage = {
      id: "parallel", type: "assistant", time: { created: 2, completed: 5 }, content: [], finish: "tool-calls",
      hasTools: true, tools: [
        { callId: "report-call", name: names.submit_report, status: "completed" },
        { callId: "read-call", name: names.readThought, status: "completed" },
      ],
    };
    expect(observe({ messages: [user, parallel, final, idle], receipts: [parallelRead, parallelReport] }))
      .toEqual({ state: "completed", report: parallelReport });
  });

  test("a tool-call finish with missing facts cannot be ignored", () => {
    const opaque: NativeMessage = { id: "opaque", type: "assistant", time: { created: 5, completed: 5 }, content: [], finish: "tool-calls" };
    expect(observe({ messages: [user, read, report, opaque, final, idle] })).toEqual({ state: "uncertain" });
  });

  test("a receipt-matched assistant completing after idle is unresolved", () => {
    const late: NativeMessage = { ...report, time: { created: 4, completed: 9 } };
    expect(observe({ messages: [user, read, late, final, idle] })).toEqual({ state: "uncertain" });
  });

  test("the public SDK reader projects native identities and state without tool arguments or results", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== `/api/session/${sessionId}/message` || url.searchParams.get("order") !== "asc") {
        return new Response("unexpected fixture route", { status: 404 });
      }
      return Response.json({ data: [{
        id: "host-assistant", type: "assistant", time: { created: 2, completed: 3 }, agent: "build",
        model: { providerID: "fixture", id: "fixture" }, finish: "tool-calls",
        content: [{ type: "tool", id: "host-call", name: names.readThought, time: { created: 2, completed: 3 },
          state: { status: "completed", input: { id: "private-argument-sentinel" },
            content: [{ type: "text", text: "private-result-sentinel" }] } }],
      }], cursor: {} });
    } });
    try {
      const history = createPublicContextualHistoryReader({ url: server.url.origin });
      const page = await history({ sessionID: sessionId, order: "asc" });
      expect(page.data).toEqual([{
        id: "host-assistant", type: "assistant", time: { created: 2, completed: 3 }, content: [],
        hasTools: true, tools: [{ callId: "host-call", name: names.readThought, status: "completed" }], finish: "tool-calls",
      }]);
      expect(JSON.stringify(page)).not.toContain("private-argument-sentinel");
      expect(JSON.stringify(page)).not.toContain("private-result-sentinel");
    } finally {
      await server.stop(true);
    }
  });

  test("an unknown native assistant part cannot disappear before contextual correlation", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== `/api/session/${sessionId}/message` || url.searchParams.get("order") !== "asc") {
        return new Response("unexpected fixture route", { status: 404 });
      }
      return Response.json({ data: [
        user,
        { id: "read-assistant", type: "assistant", time: { created: 2, completed: 3 }, finish: "tool-calls",
          content: [{ type: "tool", id: "read-call", name: names.readThought, state: { status: "completed", input: {}, content: [] }, time: { created: 2, completed: 3 } }] },
        { id: "report-assistant", type: "assistant", time: { created: 4, completed: 5 }, finish: "tool-calls",
          content: [{ type: "tool", id: "report-call", name: names.submit_report, state: { status: "completed", input: {}, content: [] }, time: { created: 4, completed: 5 } }] },
        { id: "final", type: "assistant", time: { created: 6, completed: 7 }, finish: "stop",
          content: [{ type: "future-native-part", payload: "opaque" }] },
        idle,
      ], cursor: {} });
    } });
    try {
      const history = createPublicContextualHistoryReader({ url: server.url.origin });
      const page = await history({ sessionID: sessionId, order: "asc" });
      expect(observe({ messages: page.data }).state).toBe("uncertain");
    } finally {
      await server.stop(true);
    }
  });
});
