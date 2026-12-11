import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RejectionService } from "../src/domain/rejection";
import { RunConflictError, RunFenceError, RunForbiddenError, RunNotFoundError, RunService, type NativeDispatcher } from "../src/domain/run";
import { parseEnvelope, ProtocolValidationError, type ReportEnvelope } from "../src/domain/run-protocol";
import { SqliteAgenticExports } from "../src/storage/agentic-export";
import { SqliteCapabilityDispatcher } from "../src/storage/capability";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { SqliteRunProtocolRepository } from "../src/storage/run-protocol";
import { SqliteRunRepository } from "../src/storage/run";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { SqliteTitleRepository } from "../src/storage/title";
import { TitleService } from "../src/domain/title";
import { ValidationError } from "../src/domain/validation";
import { exportSources, renderExportReport } from "../src/domain/agentic-export";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { SqliteAgentBindings } from "../src/storage/agent-binding";
import { AgentService } from "../src/domain/agent";
import { SqliteAgentRuns } from "../src/storage/agent";
import { exportDigest, exportReportStagedContent, exportToolAgent, exportToolPermissions,
  type ExportNativeOccurrence, type ExportResultWitness, type ExportToolName } from "../src/domain/export-tools";
import { SqliteExportTools } from "../src/storage/export-tools";
import { createLogger } from "../src/logging";
import { seedLegacyExport } from "./fixtures/export-history";

const now = () => "2032-01-01T00:00:00Z";
const logger = createLogger("error",() => {});
const native: NativeDispatcher = { submit: async () => {}, observe: async () => "running" };
const envelope = (markdown: string, sourceThoughtIds: readonly string[]): ReportEnvelope => ({ version: 1, kind: "report", markdown, sourceThoughtIds });

test("media citations retain source attribution and do not claim binary access", () => {
  const sources = exportSources([{ id: "media-root", title: "Sketch.png", author: "source", kind: "media-original" }]);
  expect(sources).toEqual([{ id: "media-root", title: "Sketch.png", author: "source", kind: "media-original" }]);
  const report = renderExportReport("# Findings\n\nA recorded source.", sources);
  expect(report).toContain("Sketch");
  expect(report).toContain("media-original");
  expect(report).toMatch(/thought author:\s*source/i);
  expect(report).toMatch(/(?:descriptor|metadata)/i);
  expect(report).toMatch(/(?:binary|file).*(?:not|no)|(?:not|no).*(?:binary|file)/i);
  expect(() => exportSources([{ id: "media-root", title: "Sketch.png", author: "user", kind: "media-original" }])).toThrow(ValidationError);
});
function fixture(action: (f: ReturnType<typeof setup>, path: string) => void) {
  const dir = mkdtempSync(join("/tmp/opencode", "agentic-export-"));
  const path = join(dir, "owned.sqlite");
  const db = new Database(path);
  try { migrate(db); action(setup(db), path); } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}
function setup(db: Database) {
  let counter = 0;
  const sources = { id: () => `owned-${++counter}`, now };
  const store = new SqliteStore(db);
  store.saveThought({ id: "human", text: "cobalt human thought", title: "Human title", titleAuthor: "user", author: "user", kind: "captured-original", createdAt: now(), origin: "capture", parentId: null, sourceIds: [] });
  store.saveThought({ id: "hypothesis", text: "AI hypothesis remains attributed", title: null, titleAuthor: null, author: "ai", kind: "ai-interpretation", createdAt: now(), origin: "weave", parentId: "human", sourceIds: ["human"] });
  store.saveThought({ id: "other", text: "other retained thought", title: null, titleAuthor: null, author: "user", kind: "captured-original", createdAt: now(), origin: "capture", parentId: null, sourceIds: [] });
  store.saveConnection({ id: "link", fromId: "human", toId: "hypothesis", category: "related", proposedBy: "ai", explanation: "fixture relationship", sourceIds: ["human"] });
  store.saveResponse({ id: "shared", text: "shared retained response", role: "addendum", state: "complete", thoughtIds: ["hypothesis", "other"] });
  const runs = new SqliteRunRepository(db, sources);
  const service = new RunService({ repository: runs, dispatcher: native, ...sources });
  const exports = new SqliteAgenticExports(db, sources);
  const steps = new SqliteRunProtocolRepository(db);
  const capabilities = new SqliteCapabilityDispatcher(db, sources);
  const rejection = new RejectionService(new SqliteRejectionRepository(db));
  const titles = new TitleService(new SqliteTitleRepository(db));
  return { db, sources, store, runs, service, exports, steps, capabilities, rejection, titles };
}
function begin(f: ReturnType<typeof setup>) {
  const run = f.exports.admit("user", { request: "What connects these thoughts?" });
  const claim = f.service.claim(run.id);
  const prompt = {promptId:run.promptId,input:"test-owned export task"};
  f.steps.prepare(claim,prompt);
  const serviceUrl = "http://127.0.0.1:44999", guard = () => {};
  const bindings = new SqliteAgentBindings(f.db);
  bindings.bind(run.id,{sessionId:run.sessionId,serviceUrl,location:{directory:"/owned/workspace"},
    model:{providerID:"fixture-provider",id:"fixture-model"},permissions:exportToolPermissions,protocolVersion:1,exportAgent:exportToolAgent},claim);
  bindings.acknowledgeExportProtection(claim);
  bindings.assertActive(claim,prompt,"submit");
  bindings.assertActive(claim,prompt,"acknowledged");
  const tools = new SqliteExportTools(f.db,logger), witnesses: ExportResultWitness[] = [], calls: ExportNativeOccurrence[] = [];
  let seq = 0;
  const invoke = (tool: ExportToolName, args: object) => {
    seq++;
    const key = {sessionId:run.sessionId,promptId:run.promptId,requestId:`request-${seq}`};
    expect(tools.authorize({...key,results:witnesses},serviceUrl,guard)).toBe(true);
    const occurrence = {messageId:`message-${seq}`,toolCallId:`call-${seq}`};
    const content = tools.invoke({...key,...occurrence,tool,arguments:args},serviceUrl,guard);
    if (content === null) throw new Error("Test-owned Export occurrence was refused by transport");
    witnesses.push({...occurrence,contentSha256:exportDigest(content)});
    calls.push({...occurrence,name:tool,state:"completed"});
    return content;
  };
  return {run,claim,invoke,stage(markdown: string, sourceThoughtIds: readonly string[] = []) {
    return invoke("thoughtloom_submit_report",{markdown,sourceThoughtIds});
  }, settle() {
    return tools.settle(claim,run.sessionId,serviceUrl,run.promptId,"succeeded",calls);
  }, publish() {
    expect(tools.settle(claim,run.sessionId,serviceUrl,run.promptId,"succeeded",calls)).toBe("completed");
    const report = f.exports.report("user",run.id);
    if (!report) throw new Error("Test-owned report did not publish");
    return report;
  }};
}
function knowledge(db: Database) {
  return ["thoughts", "thought_titles", "thought_sources", "thought_source_seals", "connections", "connection_sources", "rejected_thoughts", "rejected_connections", "responses", "response_thoughts", "response_seals"].map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]);
}

test("export history is user-only, bounded, deterministic and survives reopening", () => fixture((f, path) => {
  const a = f.exports.admit("user", { request: "First question", effort: "quick" });
  const b = f.exports.admit("user", { request: "Second question", effort: "thorough" });
  const c = f.exports.admit("user", { request: "Third question" });
  const weave = f.service.admit("user", "weave").run;
  // Generic legacy export admission has no recoverable user intent.
  const legacy = seedLegacyExport(f.db,f.sources);
  const h = f.exports;
  expect(typeof h.list).toBe("function");
  expect(() => h.list("ai")).toThrow(RunForbiddenError);
  expect(() => h.get("ai", a.id)).toThrow(RunForbiddenError);
  for (const limit of [0, 201, 1.5]) expect(() => h.list("user", { limit })).toThrow(ValidationError);
  const first = h.list("user", { limit: 2 });
  expect(first.items).toHaveLength(2);
  expect(first.nextCursor).not.toBeNull();
  const second = h.list("user", { limit: 2, cursor: first.nextCursor });
  expect(second.nextCursor).toBeNull();
  const items = [...first.items, ...second.items];
  expect(items.map(item => item.id).sort()).toEqual([a.id, b.id, c.id].sort());
  expect(items.some(item => item.id === legacy.id)).toBe(false);
  expect(h.get("user", legacy.id)).toBeNull();
  expect(h.get("user", weave.id)).toBeNull();
  expect(() => h.delete("user", weave.id)).toThrow(RunNotFoundError);
  expect(() => h.delete("user", "missing-run")).toThrow(RunNotFoundError);
  expect(h.get("user", b.id)).toEqual({ id: b.id, status: "queued", createdAt: now(), request: "Second question", effort: "thorough", deletionState: "stop-required", restored: false });
  for (const item of items) expect(Object.keys(item).sort()).toEqual(["createdAt", "deletionState", "effort", "id", "request", "restored", "status"]);
  const reopened = new Database(path);
  try {
    migrate(reopened);
    const restored = new SqliteAgenticExports(reopened, f.sources);
    expect(restored.get("user", b.id)).toEqual(h.get("user", b.id));
    expect(restored.list("user", { limit: 2 })).toEqual(first);
  } finally { reopened.close(); }
}));

const ownedTables = ["runs", "export_intents", "export_reports", "run_steps", "run_context", "agent_bindings", "run_replies", "run_operation_receipts", "run_issued_thoughts",
  "export_tool_runs","export_tool_requests","export_tool_receipts"] as const;
function ownedRows(db: Database, id: string) {
  return ownedTables.map(table => [table, db.query(`SELECT * FROM ${table} WHERE ${table === "runs" ? "id" : "run_id"}=? ORDER BY rowid`).all(id)]);
}

test("a reserved native session remains owned after its completed export is deleted", () => {
  const db = new Database(":memory:");
  try {
    migrate(db, logger);
    const f = setup(db), tools = new SqliteExportTools(db, logger);
    const serviceUrl = "http://127.0.0.1:44999", guard = () => {};
    const pending = f.exports.admit("user", { request: "Synthetic pending reservation" });
    const claim = f.service.claim(pending.id);
    f.steps.prepare(claim, { promptId: pending.promptId, input: "synthetic pending input" });
    new SqliteAgentBindings(db, logger).bind(pending.id, {
      sessionId: pending.sessionId, serviceUrl, location: { directory: "/owned/workspace" },
      model: { providerID: "fixture-provider", id: "fixture-model" }, permissions: exportToolPermissions,
      protocolVersion: 1, exportAgent: exportToolAgent,
    }, claim);
    // No native create or acknowledgment occurred. The reserved ID is already managed.
    expect(tools.hasSession(pending.sessionId)).toBe(true);
    expect(tools.dispatch(pending.sessionId, serviceUrl, guard)).toEqual({ state: "prepared" });
    expect(tools.dispatch(pending.sessionId, "http://127.0.0.1:44998", guard)).toEqual({ state: "inactive" });

    const completed = begin(f);
    completed.stage("Synthetic completed report.");
    completed.publish();
    expect(tools.dispatch(completed.run.sessionId, serviceUrl, guard)).toEqual({ state: "inactive" });
    f.exports.delete("user", completed.run.id);
    expect(f.exports.get("user", completed.run.id)).toBeNull();
    expect(db.query("SELECT 1 FROM agent_bindings WHERE run_id=?").get(completed.run.id)).toBeNull();
    // Existing recognition seam must not turn an owned session into "unbound"
    // merely because its run and its private execution records were deleted.
    expect(tools.hasSession(completed.run.sessionId)).toBe(true);
    expect(tools.dispatch(completed.run.sessionId, serviceUrl, guard)).toEqual({ state: "inactive" });
    expect(tools.dispatch("ses_never_owned", serviceUrl, guard)).toEqual({ state: "unbound" });
  } finally { db.close(); }
});

test("deleting a completed export removes its local execution and report without changing knowledge or unrelated runs", () => fixture((f, path) => {
  const run = begin(f);
  run.invoke("thoughtloom_read_thought", { id: "human" });
  expect(run.stage("Retained report body.",["human"])).toBe(exportReportStagedContent);
  const report = run.publish();
  f.rejection.rejectThought("user", "human");
  const before = knowledge(f.db);
  const other = f.exports.admit("user", { request: "Unrelated export" });
  const weave = f.service.admit("user", "weave").run;
  const otherBefore = ownedRows(f.db, other.id), weaveBefore = ownedRows(f.db, weave.id);
  expect(f.db.query("SELECT 1 FROM agent_bindings WHERE run_id=?").get(run.run.id)).not.toBeNull();
  expect(f.db.query("SELECT 1 FROM run_context WHERE run_id=?").get(run.run.id)).not.toBeNull();
  expect(f.db.query("SELECT 1 FROM export_tool_receipts WHERE run_id=? AND report_json LIKE '%Retained report body.%'").get(run.run.id)).not.toBeNull();
  const h = f.exports;
  expect(typeof h.get).toBe("function");
  expect(h.get("user", run.run.id)).toMatchObject({ id: run.run.id, request: "What connects these thoughts?", status: "completed", deletionState: "ready" });
  expect(f.exports.report("user", run.run.id)).toEqual(report);
  expect(() => h.delete("ai", run.run.id)).toThrow(RunForbiddenError);
  h.delete("user", run.run.id);
  expect(h.get("user", run.run.id)).toBeNull();
  expect(h.list("user").items.some(item => item.id === run.run.id)).toBe(false);
  expect(f.exports.report("user", run.run.id)).toBeNull();
  for (const [, rows] of ownedRows(f.db, run.run.id)) expect(rows).toEqual([]);
  expect(ownedRows(f.db, other.id)).toEqual(otherBefore);
  expect(ownedRows(f.db, weave.id)).toEqual(weaveBefore);
  expect(() => f.db.run("DELETE FROM runs WHERE id=?", [weave.id])).toThrow(/immutable/i);
  expect(() => f.db.run("DELETE FROM run_steps WHERE run_id=?", [other.id])).toThrow(/immutable/i);
  expect(f.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(knowledge(f.db)).toEqual(before);
  expect(() => run.settle()).toThrow();
  expect(() => h.delete("user", run.run.id)).toThrow(RunNotFoundError);
  const reopened = new Database(path);
  try { migrate(reopened); for (const [, rows] of ownedRows(reopened, run.run.id)) expect(rows).toEqual([]); }
  finally { reopened.close(); }
}));

test("active and cancellation-pending exports cannot be deleted; settled Stop fences publication", () => fixture(f => {
  const run = begin(f);
  expect(run.stage("Late report must not publish.")).toBe(exportReportStagedContent);
  const h = f.exports;
  expect(typeof h.delete).toBe("function");
  expect(() => h.delete("user", run.run.id)).toThrow(RunConflictError);
  expect(h.get("user", run.run.id)).toMatchObject({ status: "running", deletionState: "stop-required" });
  f.service.stop("user", run.run.id);
  expect(f.steps.cancellation(run.run.id)).toBe("pending");
  expect(h.get("user", run.run.id)).toMatchObject({ status: "interrupted", deletionState: "settling" });
  expect(() => h.delete("user", run.run.id)).toThrow(RunConflictError);
  // A staged report is not proof of terminal native cancellation.
  f.steps.settleCancellation(run.run.id);
  expect(h.get("user", run.run.id)?.deletionState).toBe("ready");
  h.delete("user", run.run.id);
  expect(h.get("user", run.run.id)).toBeNull();
  for (const [, rows] of ownedRows(f.db, run.run.id)) expect(rows).toEqual([]);
  expect(() => run.settle()).toThrow();
  expect(f.exports.report("user", run.run.id)).toBeNull();
}));

test("unsubmitted Stop becomes deletable only after worker settlement", () => fixture(f => {
  const run = f.exports.admit("user", { request: "Never dispatched" });
  const h = f.exports;
  expect(typeof h.delete).toBe("function");
  f.service.stop("user", run.id);
  expect(() => h.delete("user", run.id)).toThrow(RunConflictError);
  expect(new SqliteRunWorkerState(f.db, f.sources).settleUnsubmitted(run.id)).toBe(true);
  h.delete("user", run.id);
  expect(h.get("user", run.id)).toBeNull();
}));

test("restored export Stop acknowledges local discard without changing historical execution or cancellation", () => fixture((f, path) => {
  const run = begin(f);
  expect(run.stage("Historical unpublished report.")).toBe(exportReportStagedContent);
  f.service.stop("user", run.run.id);
  expect(f.steps.cancellation(run.run.id)).toBe("pending");
  f.db.run("INSERT INTO restore_fences VALUES ('run',?,?,?,?)", [run.run.id, "a".repeat(64), now(), '{}']);
  const fence = f.db.query("SELECT * FROM restore_fences WHERE entity_kind='run' AND entity_id=?").get(run.run.id);
  const execution = ownedRows(f.db, run.run.id).filter(([table]) => table !== "export_intents");
  const knowledgeBefore = knowledge(f.db);
  const h = f.exports;
  expect(typeof h.get).toBe("function");
  expect(h.get("user", run.run.id)).toMatchObject({ status: "interrupted", restored: true, deletionState: "stop-required" });
  expect(() => h.delete("user", run.run.id)).toThrow(RunConflictError);
  const agent = new AgentService(new SqliteAgentRuns(f.db, f.sources), false);
  agent.stop("user", run.run.id);
  expect(h.get("user", run.run.id)).toMatchObject({ status: "interrupted", restored: true, deletionState: "ready" });
  expect(f.steps.cancellation(run.run.id)).toBe("pending");
  expect(ownedRows(f.db, run.run.id).filter(([table]) => table !== "export_intents")).toEqual(execution);
  expect(f.db.query("SELECT * FROM restore_fences WHERE entity_kind='run' AND entity_id=?").get(run.run.id)).toEqual(fence);
  const reopened = new Database(path);
  try { migrate(reopened); expect(new SqliteAgenticExports(reopened, f.sources).get("user", run.run.id)?.deletionState).toBe("ready"); }
  finally { reopened.close(); }
  h.delete("user", run.run.id);
  for (const [, rows] of ownedRows(f.db, run.run.id)) expect(rows).toEqual([]);
  expect(f.db.query("SELECT * FROM restore_fences WHERE entity_kind='run' AND entity_id=?").get(run.run.id)).toBeNull();
  expect(knowledge(f.db)).toEqual(knowledgeBefore);
  expect(() => run.settle()).toThrow();
  expect(f.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}));

test("a live pending export cannot forge local discard or purge authority", () => fixture(f => {
  const run = begin(f);
  f.service.stop("user", run.run.id);
  const h = f.exports;
  expect(typeof h.get).toBe("function");
  expect(h.get("user", run.run.id)).toMatchObject({ restored: false, deletionState: "settling" });
  for (const disposition of ["local-stopped", "deleting"]) {
    expect(() => f.db.run("UPDATE export_intents SET local_disposition=? WHERE run_id=?", [disposition, run.run.id])).toThrow();
  }
  expect(() => f.db.run("DELETE FROM run_steps WHERE run_id=?", [run.run.id])).toThrow(/immutable/i);
  expect(() => h.delete("user", run.run.id)).toThrow(RunConflictError);
  expect(f.steps.cancellation(run.run.id)).toBe("pending");
}));

test("restored formerly active export with no cancellation journal needs local Stop, not invented settlement", () => fixture(f => {
  const run = f.exports.admit("user", { request: "Restored queued export" });
  // Restore recovery interrupts active local work without recording a native cancellation.
  f.db.run("UPDATE runs SET status='interrupted',generation=generation+1 WHERE id=?", [run.id]);
  f.db.run("INSERT INTO restore_fences VALUES ('run',?,?,?,?)", [run.id, "c".repeat(64), now(), '{"runs.status":"queued"}']);
  const h = f.exports;
  expect(typeof h.get).toBe("function");
  expect(h.get("user", run.id)).toMatchObject({ restored: true, deletionState: "stop-required" });
  expect(() => h.delete("user", run.id)).toThrow(RunConflictError);
  new AgentService(new SqliteAgentRuns(f.db, f.sources), false).stop("user", run.id);
  expect(f.steps.cancellation(run.id)).toBe("none");
  expect(h.get("user", run.id)?.deletionState).toBe("ready");
  h.delete("user", run.id);
  for (const [, rows] of ownedRows(f.db, run.id)) expect(rows).toEqual([]);
}));

test("restored export deletion failure preserves local acknowledgement, execution and restore fence", () => fixture(f => {
  const run = f.exports.admit("user", { request: "Restored rollback" });
  f.service.stop("user", run.id);
  f.db.run("INSERT INTO restore_fences VALUES ('run',?,?,?,?)", [run.id, "b".repeat(64), now(), '{}']);
  const h = f.exports;
  expect(typeof h.delete).toBe("function");
  new AgentService(new SqliteAgentRuns(f.db, f.sources), false).stop("user", run.id);
  const before = ownedRows(f.db, run.id);
  const fence = f.db.query("SELECT * FROM restore_fences WHERE entity_kind='run' AND entity_id=?").get(run.id);
  f.db.exec("CREATE TRIGGER test_restored_delete_failure BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT,'test restored delete failure'); END");
  expect(() => h.delete("user", run.id)).toThrow(/test restored delete failure/);
  expect(ownedRows(f.db, run.id)).toEqual(before);
  expect(f.db.query("SELECT * FROM restore_fences WHERE entity_kind='run' AND entity_id=?").get(run.id)).toEqual(fence);
  expect(h.get("user", run.id)).toMatchObject({ restored: true, deletionState: "ready" });
  expect(f.steps.cancellation(run.id)).toBe("pending");
}));

test("failed execution deletion rolls back all export-owned rows together", () => fixture(f => {
  const run = begin(f);
  expect(run.stage("Rollback report.")).toBe(exportReportStagedContent);
  const report = run.publish();
  const before = ownedRows(f.db, run.run.id);
  const h = f.exports;
  expect(typeof h.delete).toBe("function");
  f.db.exec("CREATE TRIGGER test_export_delete_failure BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT,'test export delete failure'); END");
  expect(() => h.delete("user", run.run.id)).toThrow(/test export delete failure/);
  expect(h.get("user", run.run.id)?.id).toBe(run.run.id);
  expect(f.exports.report("user", run.run.id)).toEqual(report);
  expect(ownedRows(f.db, run.run.id)).toEqual(before);
}));

test("the historical decoder can still read a retained report envelope, not authorize it", () => {
  const valid = envelope("# Findings\n\nExisting thinking.", ["human", "hypothesis"]);
  expect(parseEnvelope(JSON.stringify(valid))).toEqual(valid);
  expect(parseEnvelope(JSON.stringify(envelope("No relevant findings.", [])))).toEqual(envelope("No relevant findings.", []));
  for (const invalid of [
    '{"version":1,"kind":"report","markdown":"truncated"',
    JSON.stringify({ ...valid, version: 2 }), JSON.stringify({ ...valid, id: "model-id" }),
    JSON.stringify({ ...valid, sourceThoughtIds: ["human", "human"] }), JSON.stringify({ ...valid, sourceThoughtIds: [5] }),
    JSON.stringify({ ...valid, markdown: " " }), '{"version":1,"kind":"report","markdown":"a","markdown":"b","sourceThoughtIds":[]}',
  ]) expect(() => parseEnvelope(invalid)).toThrow(ProtocolValidationError);
});

test("user admission persists immutable request and effort with standard default across reopen", () => fixture((f, path) => {
  const standard = f.exports.admit("user", { request: "Find prior thinking" });
  const quick = f.exports.admit("user", { request: "Compare sources", effort: "quick" });
  const thorough = f.exports.admit("user", { request: "Trace history", effort: "thorough" });
  expect(standard.kind).toBe("export");
  expect(f.exports.intent(standard.id)).toEqual({ request: "Find prior thinking", effort: "standard" });
  expect(f.exports.intent(quick.id)).toEqual({ request: "Compare sources", effort: "quick" });
  expect(f.exports.intent(thorough.id)).toEqual({ request: "Trace history", effort: "thorough" });
  expect(() => f.exports.admit("ai", { request: "forged user request" })).toThrow(RunForbiddenError);
  expect(() => f.exports.admit("user", { request: " " })).toThrow(ValidationError);
  expect(() => f.db.run("UPDATE export_intents SET request='changed' WHERE run_id=?", [standard.id])).toThrow(/immutable/i);
  expect(() => f.db.run("UPDATE export_intents SET effort='quick' WHERE run_id=?", [standard.id])).toThrow(/immutable/i);
  const reopened = new Database(path);
  try { migrate(reopened); expect(new SqliteAgenticExports(reopened, f.sources).intent(standard.id)).toEqual({ request: "Find prior thinking", effort: "standard" }); }
  finally { reopened.close(); }
}));

test("full-read citations finalize immutable Markdown and attribution without knowledge writes", () => fixture((f, path) => {
  const run = begin(f);
  run.invoke("thoughtloom_read_thought", { id: "human" });
  run.invoke("thoughtloom_read_thought", { id: "hypothesis" });
  f.titles.setUser("user", "human", "Current user title");
  const before = knowledge(f.db);
  expect(run.stage("# Report\n\nA connection between recorded material.",["human","hypothesis"])).toBe(exportReportStagedContent);
  const report = run.publish();
  expect(report.runId).toBe(run.run.id);
  expect(report.markdown).toContain("A connection between recorded material.");
  expect(report.markdown).toContain("human"); expect(report.markdown).toContain("hypothesis");
  expect(report.sources).toEqual([
    { id: "human", title: "Current user title", author: "user", kind: "captured-original" },
    { id: "hypothesis", title: "AI hypothesis remains attributed", author: "ai", kind: "ai-interpretation" },
  ]);
  expect(f.runs.get(run.run.id)?.status).toBe("completed");
  expect(f.runs.reply(run.run.id)).toBeNull();
  expect(knowledge(f.db)).toEqual(before);
  expect(() => f.exports.report("ai", run.run.id)).toThrow(RunForbiddenError);
  expect(() => run.settle()).toThrow(RunFenceError);
  expect(() => f.db.run("UPDATE export_reports SET markdown='changed' WHERE run_id=?", [run.run.id])).toThrow(/immutable/i);
  expect(() => f.db.run("DELETE FROM export_reports WHERE run_id=?", [run.run.id])).toThrow(/immutable/i);
  expect(() => f.db.run("INSERT OR REPLACE INTO export_reports SELECT * FROM export_reports WHERE run_id=?", [run.run.id])).toThrow(/immutable/i);
  const reopened = new Database(path);
  try { migrate(reopened); expect(new SqliteAgenticExports(reopened, f.sources).report("user", run.run.id)).toEqual(report); }
  finally { reopened.close(); }
}));

test("a report envelope cannot complete weave, Evolve or Export runs", () => fixture(f => {
  const weave = f.service.admit("user", "weave").run;
  const evolve = f.service.admit("user", "evolve", { parentId: "human", text: "user question" }).run;
  const exported = f.exports.admit("user",{request:"Native tools only"});
  const historical = seedLegacyExport(f.db,f.sources,{request:"Never replay",effort:"standard"});
  for (const run of [weave,evolve,exported,historical]) {
    const claim = f.service.claim(run.id);
    f.steps.prepare(claim, { promptId: run.promptId, input: "not an export" });
    expect(() => f.steps.completeStep(claim, run.promptId, envelope("Not a conversation reply.", []))).toThrow(RunForbiddenError);
    expect(f.exports.report("user", run.id)).toBeNull();
  }
}));

test("search snippets do not authorize citations; unknown and rejected sources cannot be published", () => fixture(f => {
  const run = begin(f);
  expect(JSON.parse(run.invoke("thoughtloom_search", { query: "cobalt" }))).toMatchObject({ type: "search", candidates: [{ id: "human" }] });
  const refusal = '{"code":"citation_not_eligible","ok":false}';
  expect(run.stage("Claim about a search candidate.",["human"])).toBe(refusal);
  expect(f.exports.report("user", run.run.id)).toBeNull();
  const unknown = begin(f);
  expect(unknown.stage("Invented citation.",["nonexistent"])).toBe(refusal);
  expect(f.exports.report("user", unknown.run.id)).toBeNull();
  const rejected = begin(f);
  rejected.invoke("thoughtloom_read_thought", { id: "human" });
  expect(rejected.stage("A now rejected source.",["human"])).toBe(exportReportStagedContent);
  f.rejection.rejectThought("user", "human");
  expect(() => rejected.settle()).toThrow(RunFenceError);
  expect(f.exports.report("user", rejected.run.id)).toBeNull();
}));

test("shared-response exposure fences publication after any associated thought is rejected", () => fixture(f => {
  const run = begin(f);
  expect(JSON.parse(run.invoke("thoughtloom_read_response", { id: "shared" }))).toMatchObject({ type: "response", response: { id: "shared" } });
  expect(run.stage("No findings based on retained sources.")).toBe(exportReportStagedContent);
  f.rejection.rejectThought("user", "other");
  expect(() => run.settle()).toThrow(RunFenceError);
  expect(f.runs.get(run.run.id)?.status).toBe("interrupted");
  expect(f.exports.report("user", run.run.id)).toBeNull();
}));

test("fault after report and terminal state exist rolls both back; Stop fences a later publication", () => fixture(f => {
  const run = begin(f);
  expect(run.stage("No relevant findings.")).toBe(exportReportStagedContent);
  f.db.exec(`CREATE TRIGGER test_report_after_terminal AFTER INSERT ON export_reports
    WHEN EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='completed') BEGIN SELECT RAISE(ABORT,'test report after both'); END;
    CREATE TRIGGER test_terminal_after_report AFTER UPDATE OF status ON runs
    WHEN NEW.status='completed' AND EXISTS(SELECT 1 FROM export_reports WHERE run_id=NEW.id) BEGIN SELECT RAISE(ABORT,'test report after both'); END;`);
  expect(() => run.settle()).toThrow(/test report after both/);
  expect(f.exports.report("user", run.run.id)).toBeNull();
  expect(f.runs.get(run.run.id)?.status).not.toBe("completed");
  f.db.exec("DROP TRIGGER test_report_after_terminal; DROP TRIGGER test_terminal_after_report");
  const report = run.publish();
  expect(report.sources).toEqual([]);
  expect(report.markdown).toContain("No relevant findings.");
  const stopped = begin(f);
  expect(stopped.stage("Must not publish.")).toBe(exportReportStagedContent);
  f.service.stop("user", stopped.run.id);
  expect(() => stopped.settle()).toThrow(RunFenceError);
  expect(f.exports.report("user", stopped.run.id)).toBeNull();
}));

test("export dispatcher denies each model knowledge write and retains unchanged knowledge", () => fixture(f => {
  const before = knowledge(f.db);
  const {run,claim} = begin(f);
  const key = {sessionId:run.sessionId,promptId:run.promptId,requestId:"malicious-request"};
  const tools = new SqliteExportTools(f.db,logger), serviceUrl = "http://127.0.0.1:44999", guard = () => {};
  expect(tools.authorize({...key,results:[]},serviceUrl,guard)).toBe(true);
  for (const request of [
    { capability: "development", arguments: { parentId: "human", text: "forged", sourceIds: [] } },
    { capability: "interpretation", arguments: { text: "forged", sourceIds: [] } },
    { capability: "title-fill", arguments: { title: "forged" } },
    { capability: "connection", arguments: { fromId: "human", toId: "other", category: "related", explanation: "forged", sourceIds: [] } },
  ]) {
    expect(tools.invoke({...key,messageId:"malicious-message",toolCallId:request.capability,tool:request.capability,
      arguments:request.arguments},serviceUrl,guard)).toBeNull();
    expect(() => f.capabilities.dispatch(claim,run.promptId,request)).toThrow(RunForbiddenError);
  }
  expect(knowledge(f.db)).toEqual(before);
}));
