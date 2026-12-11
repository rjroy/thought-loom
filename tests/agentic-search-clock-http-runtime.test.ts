import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { startDaemon } from "../src/daemon/runtime";
import type { SearchComposerView, SearchTurnControlView } from "../src/domain/agentic-search";
import type { SearchClockContext } from "../src/domain/search-time";
import { NativeSearchClient } from "./agentic-search-native-client";

test("HTTP clock observation reaches the native initial input without moving the request anchor", async () => {
  const dir = await mkdtemp(join("/tmp/opencode", "clock-http-runtime-"));
  const dbPath = join(dir, "owned.sqlite"), user = "owned-user-012345678901234567890123456789", ai = "owned-agent-01234567890123456789012345678";
  const anchor = { at: "2030-01-01T04:00:00-08:00", timeZone: "America/Los_Angeles" };
  const observed = { at: "2035-06-01T05:00:00-07:00", timeZone: "America/Los_Angeles" };
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const client = new NativeSearchClient(async ({ call }) => {
    await held;
    await call("thoughtloom_submit_search_reply", { reply: "Done.", disposition: "done", sourceThoughtIds: [] });
  });
  client.holdOutput = true;
  let poll: (() => void) | undefined;
  try {
    const daemon = await startDaemon({ dbPath, port: 0, credentials: { user, ai }, agent: {
      service: { url: "http://127.0.0.1:44991" }, directory: dir,
      model: { providerID: "owned-provider", id: "owned-model" }, effort: { quick: null, standard: null, thorough: null },
      exportTools: { callbackToken: "owned-search-callback-token-0123456789" },
    } }, () => {}, { startTimer: callback => { poll = callback; return () => {}; },
      resolveAgentService: async () => ({ url: "http://127.0.0.1:44991" }), createPublicClient: () => client, logSink: () => {} });
    try {
      client.connectDaemon(daemon.url);
      const request = (path: string, method = "GET", body?: string, extra: Record<string,string> = {}) => fetch(new URL(path, daemon.url), {
        method, headers: { authorization: `Bearer ${user}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
        body, signal: AbortSignal.timeout(3000),
      });
      const created = await request("/search-sessions", "POST", "{}", { "idempotency-key": "session" });
      expect(created.status).toBe(201);
      const { session } = await created.json() as { session: { id: string; createdAt: string } };
      const opened = await request(`/search-sessions/${session.id}/composer-contexts`, "POST", "{}");
      expect(opened.status).toBe(201);
      const composer = await opened.json() as SearchComposerView;
      const payload = { text: "OWNED-CLOCK-TURN", startingThoughtIds: [], requestClock: anchor, composerId: composer.composerId, contextToken: composer.contextToken };
      const headers = { "idempotency-key": "turn", "X-Thoughtloom-Client-Time": observed.at, "X-Thoughtloom-Client-Zone": observed.timeZone };
      const admitted = await request(`/search-sessions/${session.id}/turns`, "POST", JSON.stringify(payload), headers);
      expect(admitted.status).toBe(201);
      const control = await admitted.json() as SearchTurnControlView;
      for (let i = 0; i < 100 && client.prompts.length === 0; i++) { poll?.(); await Bun.sleep(10); }
      expect(client.prompts).toHaveLength(1);
      expect(client.scriptErrors).toEqual([]);
      const prompt = client.prompts[0]; if (!prompt) throw new Error("missing native input");
      expect(client.sessions.get(prompt.sessionID)?.permissions).toEqual(expect.arrayContaining([{ action: "*", resource: "*", effect: "deny" }]));
      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db.query("SELECT admitted_at,intent_json FROM search_turns WHERE run_id=?").get(control.run.id) as { admitted_at: string; intent_json: string };
        expect(JSON.parse(row.intent_json)).toEqual(expect.objectContaining({ requestClock: anchor, daemonObservedAt: row.admitted_at }));
        expect(row.admitted_at).toBe(control.receipt.admittedAt);
        expect(row.admitted_at).not.toBe(observed.at);
        expect(session.createdAt).not.toBe(observed.at);
        expect(db.query("SELECT input FROM run_steps WHERE run_id=? ORDER BY position").get(control.run.id)).toEqual({ input: prompt.text });
        const before = db.query("SELECT rowid,* FROM run_steps WHERE run_id=? ORDER BY position").all(control.run.id);
        for (let i = 0; i < 3; i++) {
          expect((await request(`/search-sessions/${session.id}`, "GET", undefined, headers)).status).toBe(200);
          expect((await request(`/runs/${control.run.id}`, "GET", undefined, headers)).status).toBe(200);
        }
        expect(db.query("SELECT rowid,* FROM run_steps WHERE run_id=? ORDER BY position").all(control.run.id)).toEqual(before);
        expect(client.prompts).toHaveLength(1);
        const replay = await request(`/search-sessions/${session.id}/turns`, "POST", JSON.stringify(payload), {
          ...headers, "X-Thoughtloom-Client-Time": "2035-06-01T06:00:00-07:00",
        });
        expect(replay.status).toBe(200);
        expect((await replay.json() as SearchTurnControlView).receipt).toEqual(control.receipt);
        expect(db.query("SELECT rowid,* FROM run_steps WHERE run_id=? ORDER BY position").all(control.run.id)).toEqual(before);
        expect(client.prompts).toHaveLength(1);
      } finally { db.close(); }
      const context = (JSON.parse(prompt.text) as { context: { job: { clockContext: SearchClockContext } } }).context.job.clockContext;
      expect(context.requestAnchor.clock).toEqual(anchor);
      expect(context.observedNow.clock).toEqual(observed);
      expect(context.observedNow.source).toBe("latest");
      expect(context.observedNow.offsetBasis).toBe("apparent-including-transit-delay");
      expect(context.observedNow.clientMinusDaemonMs).toBe(Date.parse(observed.at) - Date.parse(context.observedNow.daemonObservedAt));
    } finally { release(); client.holdOutput = false; await daemon.stop(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
