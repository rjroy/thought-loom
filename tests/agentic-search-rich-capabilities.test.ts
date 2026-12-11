import { expect, test } from "bun:test";
import { RejectionService } from "../src/domain/rejection";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { drive, knowledge, logger, now, setup, status } from "./agentic-search-capability-fixture";
import { cobaltQuery, nativeFixture, receipts, replyArguments, searchReplyTool } from "./agentic-search-native-fixture";

const range = { intentTurnPosition: 0, interpretation: "the repeated hour", from: "2030-11-03T01:00:00-07:00", until: "2030-11-03T02:00:00-08:00", timeZone: "America/Los_Angeles" };

test("native normalization uses the current session anchor, not a foreign turn at the same position", async () => {
  let result: unknown;
  await nativeFixture(async ({ call }) => {
    result = await call("thoughtloom_normalize_time_range", range);
    await call(searchReplyTool, replyArguments("Time range checked."));
  }, async (db, store, worker, client, id) => {
    const sessions = store.searchSessions({ id, now, logger });
    const other = sessions.create("user", "foreign", {}).session;
    const composer = sessions.openComposer("user", other.id);
    const foreign = sessions.admitTurn("user", other.id, "foreign-turn", { text: "FOREIGN-ANCHOR-SENTINEL", startingThoughtIds: [],
      requestClock: { at: "2030-01-01T03:00:00-08:00", timeZone: "America/Los_Angeles" }, composerId: composer.composerId, contextToken: composer.contextToken });
    const { runId } = setup(db, store, id);
    expect(db.query("SELECT position FROM search_turns WHERE run_id IN (?,?) ORDER BY rowid").all(foreign.run.id, runId)).toEqual([{ position: 0 }, { position: 0 }]);
    await drive(worker, db, runId);
    expect(status(db, runId)).toBe("completed");
    expect(result).toMatchObject({ range: { requestAnchor: { clock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, daemonObservedAt: now() } } });
    expect(JSON.stringify(result)).not.toContain("FOREIGN-ANCHOR-SENTINEL");
    expect(client.prompts).toHaveLength(1);
  });
});

test("native response and connection reads retain typed witnesses and exclude rejected provenance", async () => {
  const results: unknown[] = [];
  await nativeFixture(async ({ call }) => {
    results.push(await call("thoughtloom_read_response", { id: "mixed" }));
    results.push(await call("thoughtloom_read_response", { id: "safe" }));
    results.push(await call("thoughtloom_read_connection", { id: "link" }));
    await call(searchReplyTool, replyArguments("Read safe references."));
  }, async (db, store, worker, client, id) => {
    const { runId } = setup(db, store, id);
    store.saveThought({ id: "child", text: "safe child", title: null, titleAuthor: null, author: "user", kind: "captured-original", createdAt: now(), origin: "fixture", parentId: null, sourceIds: [] });
    store.saveResponse({ id: "mixed", text: "MIXED-SECRET", role: "addendum", state: "complete", thoughtIds: ["target", "hidden"] });
    store.saveResponse({ id: "safe", text: "safe response", role: "addendum", state: "complete", thoughtIds: ["target", "child"] });
    store.saveConnection({ id: "link", fromId: "target", toId: "child", category: "related", proposedBy: "user", explanation: "safe connection", sourceIds: ["hidden"] });
    const before = knowledge(db);
    await drive(worker, db, runId);
    expect(status(db, runId)).toBe("completed");
    expect(results[0]).toEqual({ type: "response", response: null });
    expect(JSON.stringify(results[1])).toContain("safe response");
    expect(JSON.stringify(results[2])).toContain("safe connection");
    expect(JSON.stringify(results)).not.toContain("MIXED-SECRET");
    expect(JSON.stringify(results[2])).not.toContain("hidden");
    const refs = db.query("SELECT kind,ref_id,full_read FROM run_context WHERE run_id=?").all(runId);
    expect(refs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "response", ref_id: "safe", full_read: 1 }), expect.objectContaining({ kind: "connection", ref_id: "link", full_read: 1 })]));
    expect(refs).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "thought", full_read: 1 })]));
    expect(client.scriptErrors).toEqual([]);
    expect(knowledge(db)).toEqual(before);
  });
});

test("a rejected old intent cannot supply its clock or prose to a restarted search", async () => {
  let turn = 0;
  await nativeFixture(async ({ call }) => {
    if (turn++ === 0) await call(searchReplyTool, replyArguments("First answer."));
    else await call("thoughtloom_normalize_time_range", range);
  }, async (db, store, worker, client, id) => {
    setup(db, store, id);
    const sessions = store.searchSessions({ id, now, logger }), session = sessions.create("user", "intent-session", {}).session;
    const firstComposer = sessions.openComposer("user", session.id);
    const first = sessions.admitTurn("user", session.id, "intent", { text: "UNSAFE-OLD-INTENT", startingThoughtIds: ["target"], requestClock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, composerId: firstComposer.composerId, contextToken: firstComposer.contextToken });
    await drive(worker, db, first.run.id);
    expect(status(db, first.run.id)).toBe("completed");
    new RejectionService(new SqliteRejectionRepository(db, logger)).rejectThought("user", "target");
    const composer = sessions.openComposer("user", session.id);
    const next = sessions.admitTurn("user", session.id, "restart", { text: "New independent question", contextMode: "restart", startingThoughtIds: [], requestClock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, composerId: composer.composerId, contextToken: composer.contextToken });
    await drive(worker, db, next.run.id);
    expect(status(db, next.run.id)).toBe("failed");
    expect(client.prompts).toHaveLength(2);
    expect(client.prompts[1]?.text).not.toContain("UNSAFE-OLD-INTENT");
    expect(JSON.stringify(receipts(db, next.run.id))).not.toContain("UNSAFE-OLD-INTENT");
  });
});

test("native discovery listing excludes removed occurrences and rejected rationale dependencies", async () => {
  let turn = 0, listing: unknown;
  await nativeFixture(async ({ call }) => {
    if (turn === 0) {
      await call("thoughtloom_read_thought", { id: "target" });
      await call("thoughtloom_add_discovery", { thoughtId: "target", why: "First rationale", evidenceThoughtIds: [] });
    } else if (turn === 1) {
      await call("thoughtloom_read_thought", { id: "target" });
      await call("thoughtloom_read_thought", { id: "evidence" });
      await call("thoughtloom_add_discovery", { thoughtId: "target", why: "UNSAFE-OLD-RATIONALE", evidenceThoughtIds: ["evidence"] });
    } else {
      listing = await call("thoughtloom_list_discoveries", { afterPosition: null, limit: 25 });
    }
    turn++;
    await call(searchReplyTool, replyArguments("Done."));
  }, async (db, store, worker, client, id) => {
    const { sessions, session, runId } = setup(db, store, id);
    store.saveThought({ id: "evidence", text: "EVIDENCE-SECRET", title: null, titleAuthor: null, author: "user", kind: "captured-original", createdAt: now(), origin: "fixture", parentId: null, sourceIds: [] });
    await drive(worker, db, runId);
    expect(status(db, runId)).toBe("completed");
    const first = db.query("SELECT id FROM search_discoveries WHERE session_id=? AND removed_at IS NULL").get(session.id) as { id: string };
    sessions.removeDiscovery("user", session.id, first.id);
    const admit = (key: string) => {
      const composer = sessions.openComposer("user", session.id);
      return sessions.admitTurn("user", session.id, key, { text: key, startingThoughtIds: [], contextMode: "restart",
        requestClock: { at: "2030-01-01T12:00:00Z", timeZone: "UTC" }, composerId: composer.composerId, contextToken: composer.contextToken });
    };
    const second = admit("rediscover");
    await drive(worker, db, second.run.id);
    expect(status(db, second.run.id)).toBe("completed");
    const active = db.query("SELECT id FROM search_discoveries WHERE session_id=? AND removed_at IS NULL").get(session.id) as { id: string };
    expect(active.id).not.toBe(first.id);
    new RejectionService(new SqliteRejectionRepository(db, logger)).rejectThought("user", "evidence");
    const third = admit("list");
    await drive(worker, db, third.run.id);
    expect(status(db, third.run.id)).toBe("completed");
    expect(listing).toMatchObject({ items: [{ id: active.id, why: null, evidenceThoughtIds: [] }] });
    expect(JSON.stringify(listing)).not.toContain(first.id);
    expect(JSON.stringify(listing)).not.toContain("EVIDENCE-SECRET");
    expect(client.prompts[2]?.text).not.toContain("UNSAFE-OLD-RATIONALE");
  });
});

test("native rich reads and time normalization share one prompt and scoped receipts", async () => {
  const results: unknown[] = [];
  await nativeFixture(async ({ call }) => {
    results.push(await call("thoughtloom_find_thoughts", cobaltQuery));
    results.push(await call("thoughtloom_related_thoughts", { thoughtId: "target", relation: "connections", limit: 25, cursor: null }));
    results.push(await call("thoughtloom_read_connection", { id: "safe-link" }));
    results.push(await call("thoughtloom_related_thoughts", { thoughtId: "target", relation: "responses", limit: 25, cursor: null }));
    results.push(await call("thoughtloom_read_response", { id: "safe-response" }));
    results.push(await call("thoughtloom_read_search_conversation", { beforePosition: null, limit: 25 }));
    results.push(await call("thoughtloom_list_discoveries", { afterPosition: null, limit: 25 }));
    results.push(await call("thoughtloom_normalize_time_range", range));
    await call(searchReplyTool, replyArguments("Reviewed context."));
  }, async (db, store, worker, client, id) => {
    const { runId } = setup(db, store, id);
    store.saveThought({ id: "child", text: "safe child", title: null, titleAuthor: null, author: "user", kind: "captured-original", createdAt: now(), origin: "fixture", parentId: null, sourceIds: [] });
    store.saveConnection({ id: "safe-link", fromId: "target", toId: "child", category: "supports", proposedBy: "user", explanation: "safe connection", sourceIds: [] });
    store.saveConnection({ id: "hidden-link", fromId: "target", toId: "hidden", category: "related", proposedBy: "user", explanation: "HIDDEN-CONNECTION-SENTINEL", sourceIds: [] });
    store.saveResponse({ id: "safe-response", text: "safe response", role: "addendum", state: "complete", thoughtIds: ["target", "child"] });
    store.saveResponse({ id: "mixed-response", text: "HIDDEN-RESPONSE-SENTINEL", role: "addendum", state: "complete", thoughtIds: ["target", "hidden"] });
    const before = knowledge(db);
    await drive(worker, db, runId);
    expect(status(db, runId)).toBe("completed");
    expect(client.prompts).toHaveLength(1);
    expect(receipts(db, runId)).toHaveLength(9);
    expect(JSON.stringify(results[1])).toContain("safe-link");
    expect(JSON.stringify(results[1])).not.toContain("hidden-link");
    expect(JSON.stringify(results[2])).toContain("safe connection");
    expect(JSON.stringify(results[3])).toContain("safe-response");
    expect(JSON.stringify(results[3])).not.toContain("mixed-response");
    expect(JSON.stringify(results[4])).toContain("safe response");
    expect(JSON.stringify(results[7])).toContain("2030-11-03T08:00:00.000Z");
    expect(JSON.stringify(results[7])).toContain("2030-11-03T10:00:00.000Z");
    for (const secret of ["HIDDEN-CONNECTION-SENTINEL", "HIDDEN-RESPONSE-SENTINEL", "REJECTED-SENTINEL"]) expect(JSON.stringify(results)).not.toContain(secret);
    expect(knowledge(db)).toEqual(before);
  });
});

for (const [tool, args] of [
  ["thoughtloom_read_search_conversation", { beforePosition: null, limit: 25, scope: "history" }],
  ["thoughtloom_read_search_conversation", { beforePosition: null, limit: 25, actor: "user" }],
  ["thoughtloom_list_discoveries", { afterPosition: null, limit: 25, sessionId: "other-session" }],
  ["thoughtloom_normalize_time_range", { ...range, sessionId: "other-session" }],
  ["thoughtloom_normalize_time_range", { ...range, intentTurnPosition: 999 }],
] as const) test(`native search rejects forged authority or unavailable anchor: ${tool} ${Object.keys(args).join(",")}`, async () => {
  await nativeFixture(async ({ call }) => { await call(tool, args); }, async (db, store, worker, client, id) => {
    const { runId } = setup(db, store, id), before = knowledge(db);
    await drive(worker, db, runId);
    expect(status(db, runId)).toBe("failed");
    expect(client.prompts).toHaveLength(1);
    expect(db.query("SELECT count(*) AS n FROM search_messages WHERE run_id=? AND role='assistant'").get(runId)).toEqual({ n: 0 });
    expect(knowledge(db)).toEqual(before);
  });
});

test("native search denies a tool outside its authority", async () => {
  let denied: string | null | undefined;
  await nativeFixture(async ({ probe, call }) => {
    denied = await probe("thoughtloom_read_import_source", { id: "source-artifact" });
    await call(searchReplyTool, replyArguments("Done."));
  }, async (db, store, worker, _client, id) => {
    const { runId } = setup(db, store, id), before = knowledge(db);
    await drive(worker, db, runId);
    expect(denied).toBeNull();
    expect(knowledge(db)).toEqual(before);
  });
});
