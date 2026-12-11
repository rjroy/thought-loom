import { expect, mock, spyOn, test } from "bun:test";

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(definition: T) => definition },
  Model: {},
  Provider: {},
}));

test("daemonUrl alone registers tools and sends a tokenless managed callback", async () => {
  const { default: plugin } = await import("./index");
  expect(plugin.id).toBe("thoughtloom");
  type Tool = {
    name: string;
    execute(input: unknown, context: { sessionID: string; id: string; messageID: string; agent: string }): Promise<unknown>;
  };
  const tools: Tool[] = [];
  const context = {
    options: { daemonUrl: "http://127.0.0.1:44999" },
    tool: { transform: async (transform: (editor: { add(tool: Tool): void }) => void) =>
      transform({ add: tool => { tools.push(tool); } }) },
  };
  await plugin.setup(context as Parameters<typeof plugin.setup>[0]);
  const read = tools.find(tool => tool.name === "thoughtloom_read_thought");
  if (!read) throw new Error("read tool was not registered");
  const requests: { url: string; authorization: string | null; body: unknown }[] = [];
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, authorization: request.headers.get("authorization"), body: await request.json() });
    return Response.json({ id: "visible", text: "synthetic result" });
  });
  try {
    await read.execute({ id: "visible" }, {
      sessionID: "ses_owned", id: "ignored", messageID: "ignored", agent: "fixture",
    });
    expect(requests).toEqual([{
      url: "http://127.0.0.1:44999/internal/opencode/v1/session-tool-call",
      authorization: null,
      body: { sessionId: "ses_owned", tool: "thoughtloom_read_thought", arguments: { id: "visible" } },
    }]);
  } finally { fetchMock.mockRestore(); }
});

test("tokenless plugin refuses remote callback endpoints, including HTTPS", async () => {
  const { default: plugin } = await import("./index");
  const context = {
    options: { daemonUrl: "https://example.com" },
    tool: { transform: async () => {} },
  };
  await expect(plugin.setup(context as Parameters<typeof plugin.setup>[0])).rejects.toThrow();
});

test.each(["https://127.0.0.1:44999", "http://[::1]:44999", "http://localhost:44999"])(
  "plugin rejects %s rather than using an indirect or unsupported endpoint", async daemonUrl => {
    const { default: plugin } = await import("./index");
    let registered = false;
    const context = {
      options: { daemonUrl },
      tool: { transform: async () => { registered = true; } },
    };
    await expect(plugin.setup(context as Parameters<typeof plugin.setup>[0])).rejects.toThrow("Invalid Thoughtloom daemon endpoint");
    expect(registered).toBe(false);
  },
);

test("standalone credential is tried only after a definite managed read denial", async () => {
  const { default: plugin } = await import("./index");
  type Tool = {
    name: string;
    execute(input: unknown, context: { sessionID: string; id: string; messageID: string; agent: string }): Promise<unknown>;
  };
  const tools: Tool[] = [];
  const context = {
    options: { daemonUrl: "http://127.0.0.1:44999", standaloneToken: "separate-read-token" },
    tool: { transform: async (transform: (editor: { add(tool: Tool): void }) => void) =>
      transform({ add: tool => { tools.push(tool); } }) },
  };
  await plugin.setup(context as Parameters<typeof plugin.setup>[0]);
  const read = tools.find(tool => tool.name === "thoughtloom_read_thought");
  if (!read) throw new Error("read tool was not registered");
  const auth: (string | null)[] = [];
  let denial = 403;
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    auth.push(request.headers.get("authorization"));
    return auth.length === 1 ? new Response(null, { status: denial }) : Response.json({ id: "visible", text: "fixture" });
  });
  const execution = { sessionID: "ses_ordinary", id: "ignored", messageID: "ignored", agent: "fixture" };
  try {
    await read.execute({ id: "visible" }, execution);
    expect(auth).toEqual([null, "Bearer separate-read-token"]);
    auth.length = 0;
    denial = 401;
    await expect(read.execute({ id: "visible" }, execution)).rejects.toThrow();
    expect(auth).toEqual([null]);
  } finally { fetchMock.mockRestore(); }
});
