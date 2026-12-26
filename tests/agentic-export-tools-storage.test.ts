import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import { AgentBindingError, allowsNativeTools, assertNativeSessionBinding, normalizeBinding } from "../src/agent/binding";
import type { AgentBinding } from "../src/agent/opencode-adapter";
import { captureBackup } from "../src/backup/capture";
import { decodeManifest } from "../src/backup/decode";
import { readSqlSnapshot, validateBytes } from "../src/backup/records";
import { restoreBackup } from "../src/backup/restore-staging";
import { exportDigest, exportReportStagedContent, exportToolAgent, exportToolCall, type ExportNativeOccurrence, type ExportToolCall } from "../src/domain/export-tools";
import { RunConflictError, RunFenceError, type RunSources } from "../src/domain/run";
import { RejectionService } from "../src/domain/rejection";
import { createLogger } from "../src/logging";
import { SqliteAgentBindings } from "../src/storage/agent-binding";
import { SqliteAgenticExports } from "../src/storage/agentic-export";
import { SqliteExportTools } from "../src/storage/export-tools";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { SqliteRunRepository } from "../src/storage/run";
import { SqliteRunOperations } from "../src/storage/run-operations";
import { SqliteRunProtocolRepository } from "../src/storage/run-protocol";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { seedLegacyExport } from "./fixtures/export-history";

const now = () => "2031-01-02T03:04:05.000Z";
const serviceUrl = "http://127.0.0.1:44998";
const logger = createLogger("error",() => {});
const directory = "/owned/native-export";
const model = {providerID:"owned-export-provider",id:"owned-export-model"};
const exportPermissions: AgentBinding["permissions"] = [
  {action:"*",resource:"*",effect:"deny"},
  {action:"thoughtloom_search",resource:"*",effect:"allow"},
  {action:"thoughtloom_read_thought",resource:"*",effect:"allow"},
  {action:"thoughtloom_read_connection",resource:"*",effect:"allow"},
  {action:"thoughtloom_read_response",resource:"*",effect:"allow"},
  {action:"thoughtloom_submit_report",resource:"*",effect:"allow"},
];
const guard = () => {};
const thoughtId = "owned-full-read";
const thoughtText = "A synthetic source references a quiet café.";
function identity(): RunSources {
  let counter = 0;
  return {id:() => `owned-run-${++counter}`,sessionId:() => `ses_owned_${++counter}`,promptId:() => `msg_owned_${++counter}`,now,logger};
}
function seed(db: Database) {
  migrate(db,logger);
  new SqliteStore(db).saveThought({id:thoughtId,text:thoughtText,title:"A quiet café",titleAuthor:"user",author:"user",
    kind:"captured-original",createdAt:now(),origin:"owned-test",parentId:null,sourceIds:[]});
}
function begin(db: Database, ids: RunSources) {
  const exports = new SqliteAgenticExports(db,ids);
  const run = exports.admit("user",{request:"Review the owned source"});
  const claim = new SqliteRunRepository(db,ids).claim(run.id);
  const prompt = {promptId:run.promptId,input:"Exact owned request"};
  new SqliteRunProtocolRepository(db,logger).prepare(claim,prompt);
  const bindings = new SqliteAgentBindings(db,logger);
  const binding: AgentBinding = {sessionId:run.sessionId,serviceUrl,location:{directory},model,
    permissions:exportPermissions,protocolVersion:1,exportAgent:exportToolAgent};
  bindings.bind(run.id,binding,claim);
  expect(() => bindings.assertActive(claim,prompt,"submit")).toThrow(RunFenceError);
  bindings.acknowledgeExportProtection(claim);
  bindings.assertActive(claim,prompt,"submit");
  const key = {sessionId:run.sessionId,promptId:run.promptId,requestId:"first-request"};
  const read: ExportToolCall = {...key,messageId:"read-message",toolCallId:"read-call",tool:"thoughtloom_read_thought",arguments:{id:thoughtId}};
  const tools = new SqliteExportTools(db,logger);
  expect(tools.authorize({...key,results:[]},serviceUrl,guard)).toBe(true);
  return {exports,run,claim,prompt,bindings,binding,tools,key,read};
}
function later(f: ReturnType<typeof begin>, markdown: string) {
  const text = f.tools.invoke(f.read,serviceUrl,guard);
  if (!text) throw new Error("Owned read was denied");
  expect(text).toContain(thoughtText);
  const submit = {...f.key,requestId:"later-request",messageId:"submit-message",toolCallId:"submit-call",tool:"thoughtloom_submit_report",
    arguments:{markdown,sourceThoughtIds:[thoughtId]}} as const;
  const witness = {messageId:f.read.messageId,toolCallId:f.read.toolCallId,contentSha256:exportDigest(text)};
  expect(f.tools.authorize({...submit,results:[{...witness,contentSha256:exportDigest(text.slice(0,-1))}]},serviceUrl,guard)).toBe(false);
  expect(f.tools.authorize({...submit,results:[witness]},serviceUrl,guard)).toBe(true);
  expect(f.tools.invoke(submit,serviceUrl,guard)).toBe(exportReportStagedContent);
  return {submit,text};
}
function occurrence(call: ExportToolCall, name: ExportNativeOccurrence["name"], state: ExportNativeOccurrence["state"] = "completed"): ExportNativeOccurrence {
  return {messageId:call.messageId,toolCallId:call.toolCallId,name,state};
}

test("new legacy guarded Export and Weaver keep their directory and named agents but use the top-level model", async () => {
  const db = new Database(":memory:"), ids = identity();
  seed(db);
  const shared = {directory:"/owned/default",model:{providerID:"owned-shared-provider",id:"owned-shared-model"}};
  const legacy = seedLegacyExport(db,ids,{request:"legacy",effort:"standard"});
  const modern = new SqliteAgenticExports(db,ids).admit("user",{request:"native",effort:"quick"});
  const weave = new SqliteRunOperations(db,ids).admitWeave("user",{subjectId:thoughtId,triggerId:"owned-weave"});
  const worker = new ConfiguredRunWorker({db,...ids,config:{service:{url:serviceUrl},...shared,
    effort:{quick:"low",standard:"normal",thorough:"high"},exportTools:{callbackToken:"owned-callback",directory,model}},
    resolve:async () => ({url:serviceUrl}),client:() => { throw new Error("Binding selection cannot create a native client"); }});
  try {
    for (const run of [legacy,modern,weave]) await worker.tick(run.id);
    const bindings = new SqliteAgentBindings(db,logger);
    expect(bindings.get(legacy.id)).toBeNull();
    expect(new SqliteRunRepository(db,ids).get(legacy.id)).toEqual(legacy);
    const weaver = bindings.get(weave.id);
    expect(weaver?.location.directory).toBe(directory);
    expect(weaver?.model).toEqual({...shared.model,variant:"normal"});
    expect(weaver?.workflowAgent).toBe("thoughtloom-weaver");
    expect(weaver?.exportAgent).toBeUndefined();
    const native = bindings.get(modern.id);
    expect(native?.location.directory).toBe(directory);
    expect(native?.model).toEqual({...shared.model,variant:"low"});
    expect(native?.exportAgent).toBe(exportToolAgent);
    expect(native?.permissions).toEqual(exportPermissions);
    if (!native) throw new Error("Missing native Export binding");
    expect(allowsNativeTools(native)).toBe(false);
  } finally { await worker.drain(); db.close(); }
});

test("configured workers leave both unsubmitted and completed-but-unpublished predecessor Export work inert", async () => {
  const db = new Database(":memory:"), ids = identity();
  seed(db);
  const pending = seedLegacyExport(db,ids,{request:"Unsubmitted predecessor question",effort:"standard"});
  const returned = seedLegacyExport(db,ids,{request:"Predecessor already returned",effort:"standard"});
  const runs = new SqliteRunRepository(db,ids), bindings = new SqliteAgentBindings(db);
  const previousClaim = runs.claim(returned.id);
  const savedBinding: AgentBinding = {sessionId:returned.sessionId,serviceUrl,location:{directory:"/owned/legacy"},
    model:{providerID:"legacy-provider",id:"legacy-model"},protocolVersion:1,permissions:[{action:"*",resource:"*",effect:"deny"}]};
  bindings.bind(returned.id,savedBinding,previousClaim);
  db.run("UPDATE run_steps SET input=? WHERE run_id=?",["historical prompt",returned.id]);
  db.run("UPDATE runs SET status='running' WHERE id=?",[returned.id]);
  db.run("UPDATE run_steps SET state='completed', native_state='completed', envelope_json=? WHERE run_id=?",
    [JSON.stringify({version:1,kind:"report",markdown:"Old assistant text must not publish",sourceThoughtIds:[]}),returned.id]);
  const journal = () => ["runs","run_steps","agent_bindings","export_tool_runs","export_reports"].map(table =>
    db.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = journal();
  let discovery = 0, clients = 0;
  const worker = new ConfiguredRunWorker({db,...ids,config:{service:{url:serviceUrl},directory:"/owned/ordinary",
    model:{providerID:"owned",id:"model"},effort:{quick:null,standard:null,thorough:null},
    exportTools:{callbackToken:"owned-callback",directory,model}},
    resolve:async () => { discovery++; return {url:serviceUrl}; },
    client:() => { clients++; throw new Error("Predecessor work must not reach transport"); },
  });
  try {
    for (let i=0;i<3;i++) for (const run of [pending,returned]) await worker.tick(run.id);
    expect(journal()).toEqual(before);
    expect(discovery).toBe(0);
    expect(clients).toBe(0);
    const history = new SqliteAgenticExports(db,ids);
    expect(history.get("user",returned.id)).toMatchObject({status:"running",deletionState:"stop-required"});
    expect(history.report("user",returned.id)).toBeNull();
    history.stop("user",returned.id);
    expect(runs.get(returned.id)?.status).toBe("interrupted");
  } finally { worker.pause(); await worker.drain(); db.close(); }
});

test("native Export normalization, storage and readback reject widened or reordered policies", () => {
  const db = new Database(":memory:"), ids = identity();
  try {
    seed(db);
    const f = begin(db,ids);
    const legacy = {sessionId:f.binding.sessionId,serviceUrl,location:{directory},model,protocolVersion:1};
    const session = {id:f.binding.sessionId,location:{directory},model,agent:exportToolAgent,permissions:exportPermissions,
      metadata:{owner:"thoughtloom",runId:f.run.id,protocolVersion:"1",transport:"export-tools-v1"}};
    expect(() => assertNativeSessionBinding(f.run.id,f.binding,session)).not.toThrow();
    expect(() => normalizeBinding({...legacy,permissions:exportPermissions})).toThrow(AgentBindingError);
    const changed: readonly AgentBinding["permissions"][] = [
      exportPermissions.slice(0,1), exportPermissions.slice(0,-1), [...exportPermissions].reverse(),
      [...exportPermissions,{action:"shell",resource:"*",effect:"allow"}],
      [{action:"*",resource:"*",effect:"allow"}],
      [exportPermissions[0],{action:"thoughtloom_*",resource:"*",effect:"allow"}],
    ];
    for (const permissions of changed) {
      expect(() => normalizeBinding({...legacy,exportAgent:exportToolAgent,permissions})).toThrow(AgentBindingError);
      expect(() => f.bindings.bind(f.run.id,{...f.binding,permissions},f.claim)).toThrow(AgentBindingError);
      expect(() => assertNativeSessionBinding(f.run.id,f.binding,{...session,permissions})).toThrow(AgentBindingError);
    }
    expect(f.bindings.get(f.run.id)?.permissions).toEqual(exportPermissions);
    const unbound = f.exports.admit("user",{request:"Tool-mode binding guard"});
    expect(() => db.run(`INSERT INTO agent_bindings(run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version)
      VALUES (?,?,?,?,?,?,1)`,[unbound.id,unbound.sessionId,serviceUrl,directory,JSON.stringify(model),JSON.stringify(changed[0])]))
      .toThrow("native Export binding requires its exact tool policy");
  } finally { db.close(); }
});

test("Stop refuses a late authorized occurrence after reopen without erasing an accepted result", async () => {
  const root = await mkdtemp(join("/tmp/opencode","export-tools-stop-"));
  const path = join(root,"owned.sqlite"), ids = identity();
  try {
    let db = new Database(path);
    seed(db);
    const f = begin(db,ids), {submit,text} = later(f,"# Never publish");
    try {
      expect(f.tools.invoke(f.read,serviceUrl,guard)).toBe(text);
      expect(f.tools.invoke({...f.read,arguments:{id:"different"}},serviceUrl,guard)).toBeNull();
      f.exports.stop("user",f.run.id);
      expect(f.exports.get("user",f.run.id)?.deletionState).toBe("settling");
    } finally { db.close(); }
    db = new Database(path);
    try {
      migrate(db,logger);
      const tools = new SqliteExportTools(db,logger), stores = new SqliteAgenticExports(db,ids);
      const late = {...f.read,toolCallId:"late-call"};
      const observed = [occurrence(f.read,"thoughtloom_read_thought"),occurrence(submit,"thoughtloom_submit_report"),occurrence(late,"thoughtloom_read_thought","error")];
      const bindings = new SqliteAgentBindings(db,logger), journal = bindings.cancellationJournal(f.run.id,f.prompt);
      const state = new SqliteRunWorkerState(db,ids);
      expect(() => state.settleOrdinaryCancellation(journal,f.binding,observed)).toThrow(RunFenceError);
      expect(tools.invoke(f.read,serviceUrl,guard)).toBeNull();
      expect(tools.invoke(late,serviceUrl,guard)).toBeNull();
      expect(db.query(`SELECT disposition,content FROM export_tool_receipts WHERE run_id=? AND tool_call_id='late-call'`).get(f.run.id))
        .toEqual({disposition:"refused-no-effect",content:null});
      state.settleOrdinaryCancellation(journal,f.binding,observed);
      expect(stores.get("user",f.run.id)?.deletionState).toBe("ready");
      expect(stores.report("user",f.run.id)).toBeNull();
      stores.delete("user",f.run.id);
      expect(tools.dispatch(f.run.sessionId,serviceUrl,guard)).toEqual({state:"inactive"});
      for (const table of ["export_tool_runs","export_tool_requests","export_tool_receipts","run_context"]) {
        expect(db.query(`SELECT * FROM ${table} WHERE run_id=?`).all(f.run.id)).toEqual([]);
      }
      expect(db.query("SELECT text FROM thoughts WHERE id=?").get(thoughtId)).toEqual({text:thoughtText});
    } finally { db.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("rejecting an exposed thought blocks replay and later context, even before any report is staged", () => {
  const db = new Database(":memory:");
  try {
    seed(db);
    const f = begin(db,identity());
    expect(f.tools.invoke({...f.read,toolCallId:"invalid-args",arguments:{extra:true}},serviceUrl,guard)).toBe('{"code":"invalid_arguments","ok":false}');
    const content = f.tools.invoke(f.read,serviceUrl,guard);
    if (!content) throw new Error("Owned read did not deliver a receipt");
    new RejectionService(new SqliteRejectionRepository(db,logger)).rejectThought("user",thoughtId);
    expect(f.tools.invoke(f.read,serviceUrl,guard)).toBeNull();
    expect(f.tools.authorize({...f.key,requestId:"after-rejection",
      results:[{messageId:f.read.messageId,toolCallId:f.read.toolCallId,contentSha256:exportDigest(content)}]},serviceUrl,guard)).toBe(false);
    expect(f.tools.dispatch(f.run.sessionId,serviceUrl,guard)).toEqual({state:"inactive"});
  } finally { db.close(); }
});

test("JSON-escaped lone surrogates in Export Markdown are refused before staging and a valid retry remains backupable", async () => {
  const root = await mkdtemp(join("/tmp/opencode","export-tools-unicode-"));
  const path = join(root,"owned.sqlite"), outputDirectory = join(root,"backup");
  const valid = "\uFEFF# Unicode report\n\nCafé 🧵; this literal replacement glyph is valid: \uFFFD.";
  try {
    await mkdir(outputDirectory,{mode:0o700});
    const db = new Database(path);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      seed(db);
      const f = begin(db,identity());
      const refusal = '{"code":"invalid_arguments","ok":false}';
      const invalid: ExportNativeOccurrence[] = [];
      for (const [index,unpaired] of ["\ud800","\udc00"].entries()) {
        const wire = JSON.stringify({...f.key,messageId:"submit-message",toolCallId:`invalid-${index}`,tool:"thoughtloom_submit_report",
          arguments:{markdown:`Invalid ${unpaired} Markdown`,sourceThoughtIds:[]}});
        expect(wire).toContain(index === 0 ? "\\ud800" : "\\udc00");
        const call = exportToolCall(JSON.parse(wire));
        expect(f.tools.invoke(call,serviceUrl,guard)).toBe(refusal);
        invalid.push(occurrence(call,"thoughtloom_submit_report"));
        expect(db.query(`SELECT disposition,content_sha256 AS digest,report_json AS report FROM export_tool_receipts
          WHERE run_id=? AND tool_call_id=?`).get(f.run.id,call.toolCallId)).toEqual({
          disposition:"refused-no-effect",digest:exportDigest(refusal),report:null,
        });
        expect(f.exports.report("user",f.run.id)).toBeNull();
      }
      const submit: ExportToolCall = {...f.key,messageId:"submit-message",toolCallId:"valid-submit",tool:"thoughtloom_submit_report",
        arguments:{markdown:valid,sourceThoughtIds:[]}};
      expect(f.tools.invoke(submit,serviceUrl,guard)).toBe(exportReportStagedContent);
      expect(f.exports.report("user",f.run.id)).toBeNull();
      expect(f.tools.settle(f.claim,f.run.sessionId,serviceUrl,f.prompt.promptId,"succeeded",
        [...invalid,occurrence(submit,"thoughtloom_submit_report")])).toBe("completed");
      expect(f.exports.report("user",f.run.id)?.markdown.split("\n\n## Sources\n")[0]).toBe(valid);
    } finally { db.close(); }
    const backup = await captureBackup({databasePath:path,mediaDirectory:`${path}.media`,outputDirectory,logger});
    const manifest = decodeManifest(await readFile(join(backup.snapshotDirectory,"manifest.json")));
    expect(manifest.tables.find(table => table.name === "export_reports")?.rowCount).toBe("1");
    expect(manifest.tables.find(table => table.name === "export_tool_receipts")?.rowCount).toBe("3");
  } finally { await rm(root,{recursive:true,force:true}); }
},15000);

test("JSON-escaped NUL in Export Markdown is refused before staging", () => {
  const db = new Database(":memory:");
  try {
    seed(db);
    const f = begin(db,identity());
    const submit = {...f.key,messageId:"nul-submit-message",tool:"thoughtloom_submit_report"};
    for (const [index,markdown] of ["\u0000# Report", "# Report\u0000and more text"].entries()) {
      const wire = JSON.stringify({...submit,toolCallId:`nul-${index}`,arguments:{markdown,sourceThoughtIds:[]}});
      expect(wire).toContain("\\u0000");
      const call = exportToolCall(JSON.parse(wire));
      expect(f.tools.invoke(call,serviceUrl,guard)).toBe('{"code":"invalid_arguments","ok":false}');
      expect(db.query(`SELECT disposition,report_json AS report FROM export_tool_receipts WHERE run_id=? AND tool_call_id=?`)
        .get(f.run.id,call.toolCallId)).toEqual({disposition:"refused-no-effect",report:null});
    }
    const valid: ExportToolCall = {...submit,toolCallId:"valid-submit",arguments:{markdown:"# Report without NUL",sourceThoughtIds:[]}};
    expect(f.tools.invoke(valid,serviceUrl,guard)).toBe(exportReportStagedContent);
  } finally { db.close(); }
});

test("logical-14 capture retains staged and published receipts but restore fences staged output", async () => {
  const root = await mkdtemp(join("/tmp/opencode","export-tools-backup-"));
  const path = join(root,"owned.sqlite"), outputDirectory = join(root,"backup"), ids = identity();
  try {
    await mkdir(outputDirectory,{mode:0o700});
    const db = new Database(path);
    let published, staged;
    try {
      db.exec("PRAGMA journal_mode=WAL");
      seed(db);
      published = begin(db,ids);
      staged = begin(db,ids);
      const draft = later(published,"# The published report");
      later(staged,"# The staged-only report");
      const evidence = [occurrence(published.read,"thoughtloom_read_thought"),occurrence(draft.submit,"thoughtloom_submit_report")];
      expect(published.tools.settle(published.claim,published.run.sessionId,serviceUrl,published.prompt.promptId,"succeeded",evidence.slice(0,1))).toBe("uncertain");
      expect(published.tools.settle(published.claim,published.run.sessionId,serviceUrl,published.prompt.promptId,"succeeded",evidence)).toBe("completed");
    } finally { db.close(); }
    const reader = new Database(path,{readonly:true,safeIntegers:true});
    try {
      const snapshot = readSqlSnapshot(reader,() => {});
      validateBytes(snapshot);
      const incorrectPermissions = {storage:"text" as const,bytes:new TextEncoder().encode(JSON.stringify(exportPermissions.slice(0,1)))};
      const altered = snapshot.tables.map(table => table.shape.name !== "agent_bindings" ? table : {...table,
        rows:table.rows.map(row => ({...row,values:{...row.values,permissions_json:incorrectPermissions}}))});
      expect(() => validateBytes({...snapshot,tables:altered})).toThrow();
    } finally { reader.close(); }
    const backup = await captureBackup({databasePath:path,mediaDirectory:`${path}.media`,outputDirectory,logger});
    const {appSchema,tables} = decodeManifest(await readFile(join(backup.snapshotDirectory,"manifest.json")));
    expect(appSchema).toBe("thoughtloom-logical-14");
    expect(tables.filter(item => item.name.startsWith("export_tool_")).map(({name,rowCount}) => [name,rowCount])).toEqual([
      ["export_tool_receipts","4"],["export_tool_requests","4"],["export_tool_runs","2"],
    ]);
    const restored = await restoreBackup({snapshotDirectory:backup.snapshotDirectory,targetDirectory:join(root,"target"),restoredAt:now(),logger});
    const recovered = new Database(restored.databasePath);
    try {
      migrate(recovered,logger);
      const exports = new SqliteAgenticExports(recovered,ids), tools = new SqliteExportTools(recovered,logger);
      expect(exports.report("user",published.run.id)?.markdown).toContain("# The published report");
      expect(exports.report("user",staged.run.id)).toBeNull();
      expect(tools.dispatch(staged.run.sessionId,serviceUrl,guard)).toEqual({state:"inactive"});
      expect(tools.invoke(staged.read,serviceUrl,guard)).toBeNull();
      expect(() => exports.delete("user",staged.run.id)).toThrow(RunConflictError);
      exports.stop("user",staged.run.id);
      exports.delete("user",staged.run.id);
      expect(recovered.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(recovered.query("SELECT count(*) AS n FROM export_tool_runs").get()).toEqual({n:1});
    } finally { recovered.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
},15000);
