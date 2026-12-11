import { expect, test } from "bun:test";
import { Hono } from "hono";
import { validateAgentConfig } from "../src/daemon/agent-config";
import { createSessionToolRoutes, exportToolPrefix } from "../src/daemon/export-tool-routes";

test("native configuration needs only an installation identity", () => {
  const agent = {
    service: { url: "http://127.0.0.1:44999" },
    directory: "/synthetic/workspace",
    model: { providerID: "fixture", id: "fixture" },
    effort: { quick: null, standard: null, thorough: null },
    nativeTools: { installationId: "fixture-installation" },
  };
  expect(validateAgentConfig(agent)).toEqual(agent);
  expect(validateAgentConfig({ ...agent, nativeTools: { ...agent.nativeTools, callbackToken: "obsolete" } })).toEqual(agent);
});

test("tokenless managed calls retain session and tool scope", async () => {
  let reads = 0;
  const access = {
    // A legacy credential in an existing configuration must not be needed by
    // the managed caller after the tokenless transition.
    callbackToken: "legacy-synthetic-token",
    installation: "fixture-installation",
    assertServing: () => {},
    standaloneReadsEnabled: () => false,
    lookup: (_installation: string, sessionId: string) => sessionId === "ses_owned"
      ? { state: "active" as const, readableIds: ["visible"], actions: [] }
      : { state: "unmanaged" as const },
    read: (_binding: unknown, id: string) => {
      reads++;
      return { id, text: "synthetic thought" };
    },
    invoke: () => null,
  };
  const app = new Hono().route(exportToolPrefix, createSessionToolRoutes(access));
  const post = (sessionId: string, id: string) => app.request(`${exportToolPrefix}/session-tool-call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, tool: "thoughtloom_read_thought", arguments: { id } }),
  });
  const owned = await post("ses_owned", "visible");
  expect(owned.status).toBe(200);
  expect(await owned.json()).toEqual({ id: "visible", text: "synthetic thought" });
  expect((await post("ses_owned", "outside")).ok).toBe(false);
  expect((await post("ses_unknown", "visible")).ok).toBe(false);
  const rejectedHeaders: Record<string, string>[] = [
    { authorization: "Bearer legacy-synthetic-token" },
    { authorization: "invalid" },
    { origin: "http://localhost" },
    { host: "attacker.example" },
  ];
  for (const headers of rejectedHeaders) {
    const response = await app.request(`${exportToolPrefix}/session-tool-call`, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ sessionId: "ses_owned", tool: "thoughtloom_read_thought", arguments: { id: "visible" } }),
    });
    expect(response.ok).toBe(false);
  }
  expect(reads).toBe(1);
});
