import { expect, test } from "bun:test";
import { Hono } from "hono";
import { createApp } from "../src/daemon/app";
import { createExportToolRoutes, exportToolPrefix } from "../src/daemon/export-tool-routes";
import { SearchClockReceipts } from "../src/daemon/search-clock-receipts";
import { AgentService } from "../src/domain/agent";
import { CreationService } from "../src/domain/creation";
import { RejectionService } from "../src/domain/rejection";
import type { SearchClockContext } from "../src/domain/search-time";
import { TitleService } from "../src/domain/title";
import { SqliteAgentRuns } from "../src/storage/agent";
import { SqliteExportTools } from "../src/storage/export-tools";
import { nativeSearchClockIssueTable } from "../src/storage/native-workflow-tools-schema";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { SqliteTitleRepository } from "../src/storage/title";
import { drive, logger, setup, status } from "./agentic-search-capability-fixture";
import { nativeSearchService } from "./agentic-search-native-client";
import { cobaltQuery, nativeFixture, nativeWorker, receipts, replyArguments, searchReplyTool } from "./agentic-search-native-fixture";

test("an authorized native model boundary refreshes the latest scoped clock without another prompt", async () => {
  let wall = "2030-01-01T12:00:03.000Z", elapsed = 0;
  let clockReceipts: SearchClockReceipts | undefined;
  let poll: (() => Promise<void>) | undefined;
  const boundaries: { body: { results: unknown[] }; status: number; response: string }[] = [];
  await nativeFixture(async ({ call }) => {
    await call("thoughtloom_find_thoughts", cobaltQuery);
    await call("thoughtloom_read_thought", { id: "target" });
    wall = "2030-01-01T13:00:04.000Z";
    elapsed = 3_601_000;
    if (!poll) throw new Error("missing scoped poll");
    await poll();
    await call(searchReplyTool, replyArguments("Done."));
  }, async (db, store, worker, client, id) => {
    const sources = { id, now: () => wall, logger };
    const sessions = store.searchSessions(sources);
    clockReceipts = new SearchClockReceipts(sessions, () => wall);
    const rejection = new RejectionService(new SqliteRejectionRepository(db, logger));
    const creation = new CreationService({ rejection, ...sources, writes: {
      createThought: thought => store.saveThought(thought), createConnection: connection => store.saveConnection(connection),
    } });
    const app = createApp({ rejection, creation, titles: new TitleService(new SqliteTitleRepository(db, sources)),
      agents: new AgentService(new SqliteAgentRuns(db, sources), true), searchSessions: sessions,
      searchAgentsConfigured: true, searchClockReceipts: clockReceipts,
      credentials: { user: "owned-user", ai: "owned-ai" }, logger: () => {}, diagnostics: logger });
    const { runId, session } = setup(db, store, id);
    poll = async () => {
      const response = await app.request(`/search-sessions/${session.id}`, { headers: {
        authorization: "Bearer owned-user", "x-thoughtloom-client-time": "2030-01-01T12:59:30Z", "x-thoughtloom-client-zone": "UTC",
      } });
      expect(response.status).toBe(200);
    };
    const routes = new Hono().route(exportToolPrefix, createExportToolRoutes({
      token: "owned-search-callback-token-0123456789", tools: new SqliteExportTools(db, logger), workflows: worker.workflowToolBroker,
      service: async () => nativeSearchService, assertServing: () => {}, assertLive: worker.assertExportCallbackLive.bind(worker),
    }));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const copy = request.clone();
      const response = await routes.fetch(request);
      if (new URL(request.url).pathname.endsWith("/model-context")) {
        const body = await copy.json() as { results: unknown[] };
        const text = await response.clone().text();
        boundaries.push({ body, status: response.status, response: text });
        // The existing fake expects 204. Preserve the actual response above so a future
        // clock-bearing successful response can be inspected without changing the fake.
        if (response.ok && response.status !== 204) return new Response(null, { status: 204 });
      }
      return response;
    } });
    try {
      client.connectDaemon(server.url.href);
      await drive(worker, db, runId);
      expect(status(db, runId)).toBe("completed");
      expect(client.scriptErrors).toEqual([]);
      expect(client.prompts).toHaveLength(1);
      const prompt = client.prompts[0];
      if (!prompt) throw new Error("missing owned native prompt");
      const initial = (JSON.parse(prompt.text) as { context: { job: { clockContext: SearchClockContext } } }).context.job.clockContext;
      expect(initial.requestAnchor).toEqual({ clock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, daemonObservedAt: "2030-01-01T12:00:03.000Z" });
      expect(receipts(db, runId).map(receipt => receipt.tool)).toEqual([
        "thoughtloom_find_thoughts", "thoughtloom_read_thought", searchReplyTool,
      ]);
      expect(boundaries).toHaveLength(3);
      expect(boundaries.map(boundary => boundary.body.results.length)).toEqual([0, 1, 2]);
      const early = boundaries[1], refreshed = boundaries[2];
      if (!early || !refreshed) throw new Error("missing model boundaries");
      expect(early.status).toBe(204);
      expect(early.response).toBe("");
      // Proposed callback seam: successful refresh returns JSON { clockContext }.
      // A plugin-level test must separately prove that this reaches the outgoing model request.
      expect(refreshed.status).toBe(200);
      const payload = JSON.parse(refreshed.response) as { clockContext: SearchClockContext };
      expect(payload.clockContext.requestAnchor).toEqual(initial.requestAnchor);
      expect(payload.clockContext.observedNow).toEqual(expect.objectContaining({
        clock: { at: "2030-01-01T12:59:30Z", timeZone: "UTC" }, daemonObservedAt: wall, daemonNow: wall,
        ageMs: 0, source: "latest", clientMinusDaemonMs: -34_000, offsetBasis: "apparent-including-transit-delay",
      }));
      expect(db.query("SELECT input FROM run_steps WHERE run_id=? ORDER BY position").all(runId)).toEqual([{ input: prompt.text }]);
    } finally { server.stop(true); }
  }, () => wall, { monotonicNow: () => elapsed, latestObservation: owner => clockReceipts?.latest(owner) ?? null });
});

test("a cold native broker retains the last refresh across distinct owned requests", async () => {
  let wall = "2030-01-01T12:00:03.000Z", elapsed = 0;
  let clockReceipts: SearchClockReceipts | undefined;
  let poll: (() => Promise<void>) | undefined;
  let restartBroker: (() => Promise<void>) | undefined;
  const boundaries: { body: { requestId: string; results: unknown[] }; status: number; response: string }[] = [];
  await nativeFixture(async ({ call }) => {
    await call("thoughtloom_find_thoughts", cobaltQuery);
    wall = "2030-01-01T13:00:04.000Z";
    elapsed = 3_601_000;
    if (!poll || !restartBroker) throw new Error("missing fixture controls");
    await poll();
    await call("thoughtloom_read_thought", { id: "target" });
    wall = "2030-01-01T13:02:04.000Z";
    await restartBroker();
    await call("thoughtloom_find_thoughts", cobaltQuery);
    wall = "2030-01-01T14:00:05.000Z";
    elapsed = 3_601_000;
    await call(searchReplyTool, replyArguments("Done."));
  }, async (db, store, worker, client, id) => {
    const sources = { id, now: () => wall, logger };
    const sessions = store.searchSessions(sources);
    clockReceipts = new SearchClockReceipts(sessions, () => wall);
    const rejection = new RejectionService(new SqliteRejectionRepository(db, logger));
    const creation = new CreationService({ rejection, ...sources, writes: {
      createThought: thought => store.saveThought(thought), createConnection: connection => store.saveConnection(connection),
    } });
    const app = createApp({ rejection, creation, titles: new TitleService(new SqliteTitleRepository(db, sources)),
      agents: new AgentService(new SqliteAgentRuns(db, sources), true), searchSessions: sessions,
      searchAgentsConfigured: true, searchClockReceipts: clockReceipts,
      credentials: { user: "owned-user", ai: "owned-ai" }, logger: () => {}, diagnostics: logger });
    const { runId, session } = setup(db, store, id);
    poll = async () => {
      const response = await app.request(`/search-sessions/${session.id}`, { headers: {
        authorization: "Bearer owned-user", "x-thoughtloom-client-time": "2030-01-01T12:59:30Z", "x-thoughtloom-client-zone": "UTC",
      } });
      expect(response.status).toBe(200);
    };
    let broker = worker.workflowToolBroker;
    let coldWorker: ReturnType<typeof nativeWorker> | undefined;
    let coldSamples = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const routes = new Hono().route(exportToolPrefix, createExportToolRoutes({
        token: "owned-search-callback-token-0123456789", tools: new SqliteExportTools(db, logger), workflows: broker,
        service: async () => nativeSearchService, assertServing: () => {}, assertLive: worker.assertExportCallbackLive.bind(worker),
      }));
      const copy = request.clone();
      const response = await routes.fetch(request);
      if (new URL(request.url).pathname.endsWith("/model-context")) {
        const body = await copy.json() as { requestId: string; results: unknown[] };
        boundaries.push({ body, status: response.status, response: await response.clone().text() });
        if (response.ok && response.status !== 204 && request.headers.get("x-owned-replay") !== "yes") return new Response(null, { status: 204 });
      }
      return response;
    } });
    restartBroker = async () => {
      const refreshed = boundaries[1];
      if (!refreshed || refreshed.status !== 200) throw new Error("missing real clock refresh");
      // Model the daemon losing its transient browser receipts and process-local clock state.
      clockReceipts = undefined;
      elapsed = 120_000;
      coldWorker = nativeWorker(db, client, id, () => wall, {
        monotonicNow: () => elapsed, latestObservation: () => { coldSamples++; return null; },
      });
      broker = coldWorker.workflowToolBroker;
      const response = await fetch(new URL(`${exportToolPrefix}/model-context`, server.url), {
        method: "POST", headers: {
          authorization: "Bearer owned-search-callback-token-0123456789", "content-type": "application/json", "x-owned-replay": "yes",
        }, body: JSON.stringify(refreshed.body), signal: AbortSignal.timeout(3000),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(refreshed.response);
      const replay = boundaries.at(-1);
      if (!replay) throw new Error("missing replay response");
      expect(replay.status).toBe(200);
      expect(replay.response).toBe(refreshed.response);
      expect(coldSamples).toBe(0);
    };
    try {
      client.connectDaemon(server.url.href);
      await drive(worker, db, runId);
      expect(status(db, runId)).toBe("completed");
      expect(client.scriptErrors).toEqual([]);
      expect(receipts(db, runId).map(receipt => receipt.tool)).toEqual([
        "thoughtloom_find_thoughts", "thoughtloom_read_thought", "thoughtloom_find_thoughts", searchReplyTool,
      ]);
      expect(boundaries.map(boundary => boundary.body.results.length)).toEqual([0, 1, 1, 2, 3]);
      const refreshed = boundaries[1], cold = boundaries[3], later = boundaries[4];
      if (!refreshed || !cold || !later) throw new Error("missing model boundaries");
      expect(refreshed.status).toBe(200);
      const freshContext = (JSON.parse(refreshed.response) as { clockContext: SearchClockContext }).clockContext;
      expect(freshContext.observedNow.clock).toEqual({ at: "2030-01-01T12:59:30Z", timeZone: "UTC" });
      expect(cold.body.requestId).not.toBe(refreshed.body.requestId);
      expect(cold.status).toBe(204);
      expect(cold.response).toBe("");
      expect(later.status).toBe(200);
      const laterContext = (JSON.parse(later.response) as { clockContext: SearchClockContext }).clockContext;
      expect(laterContext.requestAnchor).toEqual(freshContext.requestAnchor);
      expect(laterContext.observedNow).toEqual(expect.objectContaining({
        clock: freshContext.observedNow.clock, daemonObservedAt: freshContext.observedNow.daemonObservedAt,
        daemonNow: wall, source: "last-reported",
      }));
      const issues = db.query<{ clock_context_json: string }, [string]>(
        `SELECT clock_context_json FROM ${nativeSearchClockIssueTable} WHERE run_id=? ORDER BY issue_order`).all(runId);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some(issue => issue.clock_context_json.includes("2030-01-01T12:59:30Z"))).toBe(true);
    } finally {
      server.stop(true);
      coldWorker?.pause();
      await coldWorker?.drain();
    }
  }, () => wall, { monotonicNow: () => elapsed, latestObservation: owner => clockReceipts?.latest(owner) ?? null });
});
