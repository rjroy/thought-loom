import { expect, mock, spyOn, test } from "bun:test";

// The plugin SDK is not installed in this checkout. Only its registration
// primitive is substituted; tool setup and execution remain our plugin code.
mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(definition: T) => definition },
  Model: {},
  Provider: {},
}));

test("ordinary plugin forwards the host session directly without provider interception", async () => {
  const { default: plugin } = await import("./index");
  type Tool = {
    name: string;
    execute(input: unknown, context: { sessionID: string; id: string; messageID: string; agent: string }): Promise<unknown>;
  };
  const tools: Tool[] = [];
  const hooks: string[] = [];
  const token = "synthetic-standalone-token";
  const context = {
    options: { daemonUrl: "http://127.0.0.1:44999", callbackToken: token },
    location: { directory: "/synthetic/arbitrary-workspace" },
    tool: { transform: async (transform: (editor: { add(tool: Tool): void }) => void) =>
      transform({ add: tool => { tools.push(tool); } }) },
    provider: { transform: async () => { hooks.push("provider"); } },
    config: { transform: async () => { hooks.push("config"); } },
    agent: { transform: async () => { hooks.push("agent"); } },
    session: { hook: async (name: string) => { hooks.push(name); } },
    rpc: { register: async () => { hooks.push("rpc"); } },
    storage: { get: async () => null, set: async () => {} },
  };
  let setupError: unknown;
  try {
    // Runtime fixture models only the registration surface needed by this test.
    await plugin.setup(context as Parameters<typeof plugin.setup>[0]);
  } catch (error) { setupError = error; }

  // An ordinary configuration must register tools even without a provider or
  // guarded directory. Import failures are deliberately not caught above.
  expect(setupError).toBeUndefined();
  expect(tools.map(tool => tool.name)).toContain("thoughtloom_read_thought");
  expect(hooks).not.toContain("provider");
  expect(hooks).not.toContain("config");
  expect(hooks).not.toContain("http.request");
  expect(hooks).not.toContain("http.response");
  const read = tools.find(tool => tool.name === "thoughtloom_read_thought");
  if (!read) throw new Error("read tool was not registered");
  const requests: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, method: request.method, auth: request.headers.get("authorization"), body: await request.json() });
    return Response.json({ id: "visible", text: "synthetic result" });
  });
  try {
    await read.execute({ id: "visible" }, {
      sessionID: "ses_host_owned", id: "ignored-call", messageID: "ignored-message", agent: "ordinary-agent",
    });
    expect(requests).toEqual([{
      url: "http://127.0.0.1:44999/internal/opencode/v1/session-tool-call",
      method: "POST",
      auth: `Bearer ${token}`,
      body: { sessionId: "ses_host_owned", tool: "thoughtloom_read_thought", arguments: { id: "visible" } },
    }]);
  } finally { fetchMock.mockRestore(); }
});
