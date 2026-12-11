import { expect, test } from "bun:test";
import { Hono } from "hono";
import { createSessionToolRoutes, exportToolPrefix, type SessionToolBinding } from "../src/daemon/export-tool-routes";

// The host supplies sessionId;
// there are deliberately no prompt, request, message, or occurrence identifiers.
// The lookup is authoritative for the authenticated paired installation.
type Binding =
  | { readonly state: "unmanaged" }
  | { readonly state: "pending" | "closed" }
  | { readonly state: "active"; readonly readableIds: readonly string[]; readonly actions: readonly string[] };
const readTool = "thoughtloom_read_thought";
const writeTool = "thoughtloom_development";
const pluginToken = "synthetic-bound-plugin-token";
const readToken = "synthetic-standalone-read-token";
const paired = "synthetic-paired-installation";

function fixture() {
  const state = {
    binding: { state: "unmanaged" } as Binding,
    otherBinding: { state: "active", readableIds: ["outside"], actions: [] } as Binding,
    optIn: true,
    lookupFails: false,
    installation: paired,
    rejected: false,
    reads: 0,
    writes: 0,
  };
  const sessionAccess = {
    standaloneToken: readToken,
    installation: paired,
    standaloneReadsEnabled: () => state.optIn,
    lookup: (installation: string, sessionId: string): Binding => {
      if (state.lookupFails || installation !== state.installation) throw new Error("binding unavailable");
      if (sessionId === "ses_bound") return state.binding;
      if (sessionId === "ses_other") return state.otherBinding;
      return { state: "unmanaged" };
    },
    // Synthetic data and effect callbacks stand in for the existing scoped
    // domain operations, not for authentication or session authorization.
    read: (_binding: SessionToolBinding, id: string) => {
      state.reads++;
      if (state.rejected) return null;
      if (id === "visible") return { id, text: "synthetic visible thought" };
      if (id === "outside") return { id, text: "synthetic outside thought" };
      return null;
    },
    invoke: (_binding: SessionToolBinding, _tool: string, _args: unknown) => {
      state.writes++;
      return { content: "synthetic development accepted" };
    },
  };
  const app = new Hono().route(exportToolPrefix, createSessionToolRoutes({
    ...sessionAccess, callbackToken: pluginToken, assertServing: () => {},
  }));
  const post = (token: string, sessionId: string, tool = readTool, args: unknown = { id: "visible" }) =>
    app.request(`${exportToolPrefix}/session-tool-call`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, tool, arguments: args }),
    });
  return { state, post };
}

test("paired standalone reads require opt-in and never grant writes or bound-token authority", async () => {
  const f = fixture();
  {
    expect((await f.post("wrong-token", "ses_unmanaged")).status).toBe(401);
    expect((await f.post(pluginToken, "ses_unmanaged")).ok).toBe(false);
    f.state.optIn = false;
    expect((await f.post(readToken, "ses_unmanaged")).ok).toBe(false);
    f.state.optIn = true;
    const response = await f.post(readToken, "ses_unmanaged");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "visible", text: "synthetic visible thought" });
    expect((await f.post(readToken, "ses_unmanaged", writeTool, {})).ok).toBe(false);
    expect(f.state.writes).toBe(0);
  }
});

test("bound session authority is scoped, explicit, current and cannot fall back", async () => {
  const f = fixture();
  {
    f.state.binding = { state: "active", readableIds: ["visible"], actions: [] };
    expect((await f.post(readToken, "ses_bound")).ok).toBe(false);
    expect((await f.post(pluginToken, "ses_bound")).status).toBe(200);
    f.state.installation = "synthetic-other-installation";
    expect((await f.post(pluginToken, "ses_bound")).ok).toBe(false);
    f.state.installation = paired;
    expect((await f.post(pluginToken, "ses_bound", readTool, { id: "outside" })).ok).toBe(false);
    const otherRead = await f.post(pluginToken, "ses_other", readTool, { id: "outside" });
    expect(otherRead.status).toBe(200);
    expect(await otherRead.json()).toEqual({ id: "outside", text: "synthetic outside thought" });
    expect((await f.post(pluginToken, "ses_other", readTool, { id: "visible" })).ok).toBe(false);
    expect((await f.post(pluginToken, "ses_bound", writeTool, {})).ok).toBe(false);
    expect(f.state.writes).toBe(0);
    f.state.binding = { state: "active", readableIds: ["visible"], actions: [writeTool] };
    const write = await f.post(pluginToken, "ses_bound", writeTool, {});
    expect(write.status).toBe(200);
    expect(await write.json()).toEqual({ content: "synthetic development accepted" });
    expect((await f.post(pluginToken, "ses_other", writeTool, {})).ok).toBe(false);
    expect(f.state.writes).toBe(1);
    f.state.rejected = true;
    expect((await f.post(pluginToken, "ses_bound")).ok).toBe(false);
    for (const state of ["pending", "closed"] as const) {
      f.state.binding = { state };
      expect((await f.post(pluginToken, "ses_bound")).ok).toBe(false);
      expect((await f.post(readToken, "ses_bound")).ok).toBe(false);
    }
    f.state.lookupFails = true;
    expect((await f.post(readToken, "ses_unknown")).ok).toBe(false);
  }
});
