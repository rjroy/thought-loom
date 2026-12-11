import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import plugin from "./index";
import { hash } from "./wire";

// Opt-in: bun --no-env-file test ./integrations/opencode-export/clock-context.fixture.ts
// Run with the integration's pinned SDK staged in this package's node_modules,
// as in the isolated acceptance fixture. No OpenCode process or provider is used.
type Hook = Parameters<Plugin.Context["session"]["hook"]>[1];
type HookEvent = Parameters<Hook>[0];
type HttpRequest = Extract<HookEvent, { request: Request; kind: string }>;

test("a receipt-authorized Search boundary carries only its current refreshed clock", async () => {
  const directory = "/fixture/guarded", sessionId = "session_owned", promptId = "prompt_owned";
  const agent = "thoughtloom-search", providerID = "thoughtloom-export-provider", modelId = "fixture-model";
  const history = [
    { type: "user", id: promptId, text: "owned" },
    { type: "assistant", id: "assistant_owned", agent, content: [
      { type: "tool", id: "call_owned", name: "thoughtloom_find_thoughts",
        state: { status: "completed", input: { query: "x" }, content: [{ type: "text", text: "owned result" }] } },
    ] },
  ];
  const originalHistory = structuredClone(history);
  const clockContext = {
    requestAnchor: { clock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, daemonObservedAt: "2030-01-01T12:00:03.000Z" },
    observedNow: { clock: { at: "2030-01-01T12:59:30Z", timeZone: "UTC" }, daemonObservedAt: "2030-01-01T13:00:04.000Z",
      daemonNow: "2030-01-01T13:00:04.000Z", ageMs: 0, source: "latest", clientMinusDaemonMs: -34000,
      offsetBasis: "apparent-including-transit-delay", backwardClockDiscontinuity: false },
  };
  let mode: "refresh" | "unchanged" | "malformed" | "denied" = "refresh";
  const firstWitness = { messageId: "assistant_owned", toolCallId: "call_owned", contentSha256: hash("owned result") };
  const secondWitness = { messageId: "assistant_next", toolCallId: "call_next", contentSha256: hash("next result") };
  let issuedRequestId: string | undefined;
  const callbacks: { authorization: string | null; body: { sessionId: string; promptId: string; requestId: string; results: unknown[] } }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/dispatch")) return Response.json({ state: "active", promptId, inputSha256: hash("owned"), agent,
      tools: ["thoughtloom_find_thoughts"] });
    if (!path.endsWith("/model-context")) return new Response(null, { status: 404 });
    const body = await request.json() as { sessionId: string; promptId: string; requestId: string; results: unknown[] };
    callbacks.push({ authorization: request.headers.get("authorization"), body });
    if (request.headers.get("authorization") !== "Bearer fixture-token"
        || body.sessionId !== sessionId || body.promptId !== promptId || typeof body.requestId !== "string" || !body.requestId
        || ![JSON.stringify([firstWitness]), JSON.stringify([firstWitness, secondWitness])].includes(JSON.stringify(body.results))) {
      return new Response(null, { status: 403 });
    }
    if (mode === "denied") return new Response(JSON.stringify({ clockContext }), { status: 403 });
    if (mode === "malformed") return Response.json({ clockContext: { private: "must-not-leak" } });
    if (mode === "unchanged") return new Response(null, { status: 204 });
    if (issuedRequestId === undefined) issuedRequestId = body.requestId;
    return body.requestId === issuedRequestId ? Response.json({ clockContext }) : new Response(null, { status: 204 });
  } });
  try {
    const hooks = new Map<string, Hook>();
    const entries: { provider: { id: string }; models: Map<string, unknown> }[] = [];
    const context = {
      options: { daemonUrl: server.url.href, callbackToken: "fixture-token", guardedDirectory: directory,
        isolatedProviderCatalog: true, provider: { baseURL: "http://127.0.0.1:12345/v1", apiKey: "fixture-key", modelId } },
      location: { directory },
      storage: { get: async (key: string) => key === `managed/${sessionId}`, set: async () => {} },
      rpc: { register: async () => {} },
      agent: { transform: async (edit: (editor: unknown) => void) => edit({ update() {} }) },
      tool: { transform: async (edit: (editor: unknown) => void) => edit({ add() {} }) },
      provider: { transform: async (edit: (editor: unknown) => void) => edit({
        list: () => entries, get: (id: string) => entries.find(item => item.provider.id === id),
        remove() {}, add: ({ info, models }: { info: { id: string }; models: { id: string }[] }) =>
          entries.push({ provider: info, models: new Map(models.map(model => [model.id, model])) }),
      }) },
      session: { hook: async (name: string, hook: Hook) => { hooks.set(name, hook); },
        get: async () => ({ id: sessionId, agent, location: { directory } }),
        context: async () => structuredClone(history) },
    } as unknown as Plugin.Context;
    await plugin.setup(context);
    const hook = hooks.get("http.request");
    if (!hook) throw new Error("missing request hook");
    const body = (next = false) => ({ model: modelId, stream: true, tools: [{ type: "function", function: { name: "thoughtloom_find_thoughts" } }],
      messages: [{ role: "system", content: "instructions" }, { role: "user", content: "owned" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_owned", type: "function",
          function: { name: "thoughtloom_find_thoughts", arguments: '{"query":"x"}' } }] },
        { role: "tool", tool_call_id: "call_owned", content: "owned result" },
        ...(next ? [{ role: "assistant", content: null, tool_calls: [{ id: "call_next", type: "function",
          function: { name: "thoughtloom_find_thoughts", arguments: '{"query":"y"}' } }] },
        { role: "tool", tool_call_id: "call_next", content: "next result" }] : [])] });
    const event = (role = agent, next = false): HttpRequest => ({
      sessionID: sessionId, agent: role, model: { providerID, id: modelId }, kind: "primary",
      request: new Request("http://127.0.0.1:12345/v1/chat/completions", { method: "POST", body: JSON.stringify(body(next)) }),
    }) as HttpRequest;
    const current = event();
    await hook(current);
    const outgoing = await current.request.clone().text();
    expect(outgoing.split("2030-01-01T12:59:30Z").length - 1).toBe(1);
    expect(callbacks[0]).toEqual({ authorization: "Bearer fixture-token", body: expect.objectContaining({
      sessionId, promptId, results: [firstWitness],
    }) });
    expect(history).toEqual(originalHistory);

    // A rebuilt request is the same logical model step, not a fresh clock lease.
    const retry = event();
    expect(retry.request).not.toBe(current.request);
    expect(await retry.request.clone().json()).toEqual(body());
    await hook(retry);
    expect(callbacks[1]).toEqual(callbacks[0]);
    expect(await retry.request.clone().text()).toBe(outgoing);
    expect(history).toEqual(originalHistory);

    mode = "unchanged";
    const unchanged = event();
    await hook(unchanged);
    expect(await unchanged.request.clone().json()).toEqual(body());
    for (const failure of ["malformed", "denied"] as const) {
      mode = failure;
      const rejected = event();
      await expect(Promise.resolve(hook(rejected))).rejects.toThrow();
      expect(await rejected.request.clone().text()).not.toContain("must-not-leak");
      expect(await rejected.request.clone().text()).not.toContain("2030-01-01T12:59:30Z");
    }
    const before = callbacks.length;
    await expect(Promise.resolve(hook(event("thoughtloom-export")))).rejects.toThrow();
    expect(callbacks).toHaveLength(before);
    expect(history).toEqual(originalHistory);

    // Simulate a later persisted tool result. Its changed qualified body must be
    // authorized independently and must not inherit the prior step's clock.
    history.push({ type: "assistant", id: "assistant_next", agent, content: [
      { type: "tool", id: "call_next", name: "thoughtloom_find_thoughts",
        state: { status: "completed", input: { query: "y" }, content: [{ type: "text", text: "next result" }] } },
    ] });
    const laterHistory = structuredClone(history);
    mode = "refresh";
    const later = event(agent, true);
    await hook(later);
    expect(callbacks).toHaveLength(before + 1);
    expect(callbacks[before]).toEqual({ authorization: "Bearer fixture-token", body: expect.objectContaining({
      sessionId, promptId, results: [firstWitness, secondWitness],
    }) });
    expect(callbacks[before].body.requestId).not.toBe(callbacks[0].body.requestId);
    expect(await later.request.clone().json()).toEqual(body(true));
    expect(history).toEqual(laterHistory);
  } finally {
    await Promise.resolve(server.stop(true));
  }
});
