import { expect, test } from "bun:test";
import { Hono } from "hono";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import { createExportToolRoutes, exportToolPrefix } from "../src/daemon/export-tool-routes";
import type { SearchClockContext, SearchClockDependencies, SearchClockOwner } from "../src/domain/search-time";
import { SqliteExportTools } from "../src/storage/export-tools";
import { drive, logger, setup, status } from "./agentic-search-capability-fixture";
import { nativeSearchConfig, nativeSearchService, type NativeSearchProgram } from "./agentic-search-native-client";
import { cobaltQuery, nativeFixture, replyArguments, searchReplyTool } from "./agentic-search-native-fixture";

type Boundary = { status: number; clock: SearchClockContext | null; results: number };

async function nativeBoundaries(
  change: () => void,
  verify: (initial: SearchClockContext, boundaries: Boundary[], owner: { runId: string; sessionId: string; nativeId: string }) => void,
  now: () => string,
  clock: SearchClockDependencies,
  reset?: "cache" | "replacement",
) {
  let beforeNext: (() => void) | undefined;
  const program: NativeSearchProgram = async ({ call }) => {
    await call("thoughtloom_find_thoughts", cobaltQuery);
    change();
    beforeNext?.();
    await call(searchReplyTool, replyArguments("Done."));
  };
  await nativeFixture(program, async (db, store, worker, client, id) => {
    const { runId, session } = setup(db, store, id);
    let callbackWorker = worker;
    let replacement: ConfiguredRunWorker | undefined;
    beforeNext = () => {
      if (reset === "cache") worker.forgetSearchClock(runId);
      if (reset === "replacement") {
        replacement = new ConfiguredRunWorker({ db, config: nativeSearchConfig, id, now, logger, searchClock: clock,
          resolve: async () => ({ url: nativeSearchService }), client: () => client });
        callbackWorker = replacement;
      }
    };
    const boundaries: Boundary[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const copy = request.clone();
      const routes = new Hono().route(exportToolPrefix, createExportToolRoutes({
        token: "owned-search-callback-token-0123456789", tools: new SqliteExportTools(db, logger),
        workflows: callbackWorker.workflowToolBroker, service: async () => nativeSearchService,
        assertServing: () => {}, assertLive: callbackWorker.assertExportCallbackLive.bind(callbackWorker),
      }));
      const response = await routes.fetch(request);
      if (!new URL(request.url).pathname.endsWith("/model-context")) return response;
      const body = await copy.json() as { results: unknown[] };
      const clock = response.status === 200 ? (await response.clone().json() as { clockContext: SearchClockContext }).clockContext : null;
      boundaries.push({ status: response.status, clock, results: body.results.length });
      return response.ok ? new Response(null, { status: 204 }) : response;
    } });
    try {
      client.connectDaemon(server.url.href);
      await drive(worker, db, runId);
      expect(status(db, runId)).toBe("completed");
      expect(client.scriptErrors).toEqual([]);
      expect(client.prompts).toHaveLength(1);
      const prompt = client.prompts[0];
      if (!prompt) throw new Error("missing native prompt");
      const initial = (JSON.parse(prompt.text) as { context: { job: { clockContext: SearchClockContext } } }).context.job.clockContext;
      expect(boundaries.map(boundary => boundary.results)).toEqual([0, 1]);
      expect(db.query("SELECT input FROM run_steps WHERE run_id=? ORDER BY position").all(runId)).toEqual([{ input: prompt.text }]);
      verify(initial, boundaries, { runId, sessionId: session.id, nativeId: prompt.sessionID });
    } finally {
      server.stop(true);
      if (replacement) { replacement.pause(); await replacement.drain(); }
    }
  }, now, clock);
}

test("exactly one hour does not attach a new clock at a native boundary", async () => {
  let wall = "2030-01-01T12:00:03.000Z", elapsed = 0;
  await nativeBoundaries(() => { wall = "2030-01-01T13:00:03.000Z"; elapsed = 3_600_000; }, (initial, boundaries) => {
    expect(initial.requestAnchor.clock.at).toBe("2030-01-01T12:00:00Z");
    expect(boundaries[1]).toEqual({ status: 204, clock: null, results: 1 });
  }, () => wall, { monotonicNow: () => elapsed });
});

test("a subsequent boundary uses the owned latest observation and retains the request anchor", async () => {
  let wall = "2030-01-01T12:00:03.000Z", elapsed = 0;
  const owners: SearchClockOwner[] = [];
  await nativeBoundaries(() => { wall = "2030-01-01T13:00:04.000Z"; elapsed = 3_601_000; }, (initial, boundaries, owner) => {
    expect(owners.length).toBeGreaterThanOrEqual(2);
    for (const entry of owners) expect(entry).toEqual(expect.objectContaining({
      runId: owner.runId, searchSessionId: owner.sessionId, nativeSessionId: owner.nativeId, generation: expect.any(Number),
    }));
    expect(boundaries[1]?.status).toBe(200);
    expect(boundaries[1]?.clock?.requestAnchor).toEqual(initial.requestAnchor);
    expect(boundaries[1]?.clock?.observedNow).toEqual(expect.objectContaining({
      clock: { at: "2030-01-01T10:59:50Z", timeZone: "UTC" }, daemonObservedAt: "2030-01-01T11:00:00.000Z",
      daemonNow: wall, ageMs: 7_204_000, clientMinusDaemonMs: -10_000, source: "latest",
    }));
  }, () => wall, { monotonicNow: () => elapsed, latestObservation: owner => {
    owners.push(owner);
    return elapsed ? { searchSessionId: owner.searchSessionId, clock: { at: "2030-01-01T10:59:50Z", timeZone: "UTC" },
      daemonObservedAt: "2030-01-01T11:00:00.000Z" } : null;
  } });
});

for (const reset of ["cache", "replacement"] as const) {
  test(`a cold ${reset} reconstructs the retained anchor without inventing a client sample`, async () => {
    let wall = "2030-01-01T12:00:03.000Z", elapsed = 0;
    await nativeBoundaries(() => { wall = "2030-01-01T13:00:04.000Z"; elapsed = 3_601_000; }, (initial, boundaries) => {
      expect(boundaries[1]?.status).toBe(200);
      expect(boundaries[1]?.clock?.requestAnchor).toEqual(initial.requestAnchor);
      expect(boundaries[1]?.clock?.observedNow).toEqual(expect.objectContaining({
        source: "last-reported", daemonNow: wall, ageMs: 3_601_000,
        clock: initial.requestAnchor.clock, daemonObservedAt: initial.requestAnchor.daemonObservedAt,
      }));
    }, () => wall, { monotonicNow: () => elapsed }, reset);
  });
}

for (const source of ["wall", "monotonic"] as const) {
  test(`a backwards ${source} clock forces a labeled native boundary`, async () => {
    let wall = "2030-01-01T12:00:03.000Z", elapsed = 100;
    await nativeBoundaries(() => {
      if (source === "wall") { wall = "2030-01-01T11:59:00.000Z"; elapsed = 200; }
      else elapsed = 50;
    }, (initial, boundaries) => {
      expect(boundaries[1]?.status).toBe(200);
      expect(boundaries[1]?.clock?.requestAnchor).toEqual(initial.requestAnchor);
      expect(boundaries[1]?.clock?.observedNow).toEqual(expect.objectContaining({
        backwardClockDiscontinuity: true, source: "last-reported", ...(source === "wall" ? { daemonNow: wall, ageMs: null } : {}),
      }));
    }, () => wall, { monotonicNow: () => elapsed });
  });
}

test("observation-only ticks after a lost acknowledgement do not sample or prepare", async () => {
  let wall = "2030-01-01T12:00:03.000Z", elapsed = 0, samples = 0;
  await nativeFixture(async ({ call }) => { await call(searchReplyTool, replyArguments("Done.")); },
    async (db, store, worker, client, id) => {
      const { runId } = setup(db, store, id);
      client.holdOutput = true;
      client.dropNextAck = true;
      for (let i = 0; i < 24 && client.prompts.length === 0; i++) await worker.tick(runId);
      expect(client.prompts).toHaveLength(1);
      const before = db.query("SELECT position,prompt_id,input FROM run_steps WHERE run_id=? ORDER BY position").all(runId);
      const runs = db.query("SELECT id FROM runs ORDER BY id").all();
      const sampled = samples;
      wall = "2030-01-01T13:00:04.000Z"; elapsed = 3_601_000;
      for (let i = 0; i < 5; i++) await worker.tick(runId);
      expect(samples).toBe(sampled);
      expect(client.prompts).toHaveLength(1);
      expect(db.query("SELECT position,prompt_id,input FROM run_steps WHERE run_id=? ORDER BY position").all(runId)).toEqual(before);
      expect(db.query("SELECT id FROM runs ORDER BY id").all()).toEqual(runs);
      client.holdOutput = false;
      await drive(worker, db, runId);
      expect(status(db, runId)).toBe("completed");
      expect(client.prompts).toHaveLength(1);
    }, () => wall, { monotonicNow: () => elapsed, latestObservation: () => { samples++; return null; } });
});
