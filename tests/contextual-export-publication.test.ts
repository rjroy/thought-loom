import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { correlateContextualExportHistory, type ContextualExportReceipt } from "../src/agent/history";
import { contextualExportNativeNames as names, contextualExportNativePermissions, type ContextualExportNativeSnapshot } from "../src/agent/contextual-export-observation";
import type { NativeMessage } from "../src/agent/opencode-adapter";
import { RunWorker } from "../src/agent/worker";
import { createContextualToolsRoute } from "../src/daemon/contextual-tools-route";
import { createLogger } from "../src/logging";
import { SqliteAgentRuns } from "../src/storage/agent";
import { SqliteAgenticExports } from "../src/storage/agentic-export";
import { SqliteContextualExportAuthority } from "../src/storage/contextual-export-authority";
import { ContextualExportReads } from "../src/storage/contextual-export-read";
import { initializeContextualSchema } from "../src/storage/contextual-schema";
import { ExecutionOwnerLease } from "../src/storage/execution-owner";
import { SqliteLocalWorkStops } from "../src/storage/local-work-stop";
import { migrate, SqliteStore } from "../src/storage/sqlite";

const logger = createLogger("error",() => {});
const sources = {id:() => "unused",now:() => "2030-01-02T00:00:00.000Z",logger};
const token = "owned-private-bridge-token";
const root = "owned-root", runId = "owned-export", inputId = "owned-input", input = "Synthetic owned report input";
const serviceUrl = "http://127.0.0.1:44999";

test("owned native success publishes the staged cited Markdown through the user report reader", async () => {
  const dir = mkdtempSync(join("/tmp/opencode","contextual-publication-")), path = join(dir,"owned.sqlite");
  let lease: ExecutionOwnerLease | undefined, db: Database | undefined;
  try {
    lease = await ExecutionOwnerLease.acquire(path,logger);
    db = new Database(path); migrate(db,logger); lease.register(db); initializeContextualSchema(db,lease);
    new SqliteStore(db).saveThought({id:"owned-source",text:"Synthetic source thought",title:"Owned source",
      titleAuthor:"user",author:"user",kind:"captured-original",createdAt:"2030-01-01T00:00:00.000Z",
      origin:"fixture",parentId:null,sourceIds:[]});
    const authority = new SqliteContextualExportAuthority(db,lease,logger);
    const worker = new RunWorker({db,...sources,executionOwner:lease});
    const reads = new ContextualExportReads(db,authority,logger,id => worker.allowsContextualCallback(id));
    const app = new Hono(); app.route("/",createContextualToolsRoute({credential:token,reads,logger}));
    const invoke = (assistantMessageId: string,toolCallId: string,capability: string,args: object) =>
      app.request("/internal/contextual-tools/invoke",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},
        body:JSON.stringify({rootSessionId:root,assistantMessageId,toolCallId,capability,arguments:args})});
    const knowledge = () => ["thoughts","thought_titles","thought_sources","thought_source_seals","connections","connection_sources",
      "responses","response_thoughts","response_seals","rejected_thoughts","rejected_connections"]
      .map(table => db?.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = knowledge();
    const admission = authority.prepareAdmission({runId,rootSessionId:root,inputId,input,
      createdAt:"2030-01-01T00:00:00.000Z",intent:{request:"Owned report request"},nativeBinding:{serviceUrl}});
    authority.confirmAdmission({...admission,source:"native-ack"});
    const read = await invoke("read-assistant","read-call","readThought",{id:"owned-source"});
    expect(read.status).toBe(200);
    const output = await read.text();
    expect(JSON.parse(output)).toMatchObject({type:"thought",thought:{id:"owned-source",text:"Synthetic source thought"}});
    reads.recordAssembledContext({rootSessionId:root,inputId,assemblyId:"owned-assembly",
      results:[{assistantMessageId:"read-assistant",toolCallId:"read-call",output}]});
    const markdown = "# Findings\r\n\r\n```typescript\r\nconst owned = true;\r\n```\r\n";
    const staged = await invoke("report-assistant","report-call","submit_report",{markdown,source_ids:["owned-source"]});
    expect(staged.status).toBe(200);
    expect(await staged.json()).toEqual({type:"report-staged"});
    const exports = new SqliteAgenticExports(db,sources);
    expect(exports.report("user",runId)).toBeNull();
    expect(() => exports.report("ai",runId)).toThrow();
    const persistedRead = db.query<{assistantMessageId:string;callId:string;request:string},[string]>(
      `SELECT assistant_message_id AS assistantMessageId,tool_call_id AS callId,request_json AS request
       FROM contextual_read_receipts WHERE run_id=?`).get(runId);
    const persistedStage = db.query<{assistantMessageId:string;callId:string},[string]>(
      "SELECT assistant_message_id AS assistantMessageId,tool_call_id AS callId FROM contextual_report_stages WHERE run_id=?").get(runId);
    if (!persistedRead || !persistedStage) throw new Error("Expected committed owned read and report stage");
    expect(JSON.parse(persistedRead.request)).toMatchObject({capability:"readThought",arguments:{id:"owned-source"}});
    const receipts: ContextualExportReceipt[] = [
      {assistantMessageId:persistedRead.assistantMessageId,callId:persistedRead.callId,capability:"readThought"},
      {...persistedStage,capability:"submit_report"},
    ];
    const messages: NativeMessage[] = [
      {id:inputId,type:"user",text:input,time:{created:1}},
      {id:persistedRead.assistantMessageId,type:"assistant",time:{created:2,completed:3},content:[],finish:"tool-calls",
        hasTools:true,tools:[{callId:persistedRead.callId,name:names.readThought,status:"completed"}]},
      {id:persistedStage.assistantMessageId,type:"assistant",time:{created:4,completed:5},content:[],finish:"tool-calls",
        hasTools:true,tools:[{callId:persistedStage.callId,name:names.submit_report,status:"completed"}]},
      {id:"owned-final",type:"assistant",time:{created:6,completed:7},content:[],finish:"stop"},
      {id:"owned-idle",type:"idle",time:{created:8},outcome:"succeeded"},
    ];
    const observed = correlateContextualExportHistory({sessionId:root,prompt:{promptId:inputId,input},messages,inbox:[],active:{},names,receipts});
    expect(observed).toEqual({state:"completed",report:receipts[1]});
    const failed = correlateContextualExportHistory({sessionId:root,prompt:{promptId:inputId,input},
      messages:[...messages.slice(0,-1),{id:"owned-idle",type:"idle",time:{created:8},outcome:"failed"}],inbox:[],active:{},names,receipts});
    expect(failed).toEqual({state:"invalid"});
    expect(exports.report("user",runId)).toBeNull();
    const native: ContextualExportNativeSnapshot = {serviceUrl,parentSessionId:null,
      session:{id:root,permissions:contextualExportNativePermissions,metadata:{owner:"thoughtloom",runId,protocolVersion:"contextual-v1"}},
      effectiveToolNames:Object.values(names),messages,inbox:[],active:{}};
    const finalize = (snapshot: ContextualExportNativeSnapshot) => authority.finalizeExport(runId,async target => {
      expect(target).toMatchObject({runId,rootSessionId:root,inputId,serviceUrl,inputDigest:admission.inputDigest});
      return snapshot;
    },worker);
    for (const changed of [
      {...native,serviceUrl:"http://127.0.0.1:44998"},
      {...native,session:{...native.session,id:"different-root"}},
    ]) {
      expect(await finalize(changed)).toEqual({state:"quarantined"});
      expect(exports.report("user",runId)).toBeNull();
    }
    expect(await finalize({...native,messages:[...messages.slice(0,-1),
      {id:"owned-idle",type:"idle",time:{created:8},outcome:"failed"}]})).toEqual({state:"invalid"});
    expect(exports.report("user",runId)).toBeNull();
    db.exec(`CREATE TRIGGER fixture_publication_fault AFTER INSERT ON contextual_export_publications
      BEGIN SELECT RAISE(ABORT,'owned publication failure'); END`);
    await expect(finalize(native)).rejects.toThrow();
    expect(db.query("SELECT * FROM contextual_export_publications WHERE run_id=?").all(runId)).toEqual([]);
    expect(db.query("SELECT status FROM runs WHERE id=?").get(runId)).toEqual({status:"running"});
    expect(exports.report("user",runId)).toBeNull();
    db.exec("DROP TRIGGER fixture_publication_fault");
    expect(await finalize(native)).toMatchObject({state:"completed",replayed:false});
    const report = exports.report("user",runId);
    expect(report).not.toBeNull();
    if (!report) throw new Error("Owned successful staged report was not published");
    expect(report.sources).toEqual([{id:"owned-source",title:"Owned source",author:"user",kind:"captured-original"}]);
    expect(report.markdown).toBe(`${markdown}\n\n## Sources\n\nRecorded thought identities and attribution (not endorsement):\n\n- Owned source: ID: \`"owned-source"\`; thought author: user; kind: captured-original.\n`);
    expect(knowledge()).toEqual(before);
    expect(db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
    expect(db.query("SELECT * FROM run_context WHERE run_id=? AND full_read=1").all(runId)).toEqual([]);
    db.close(); db = undefined; lease.release(); lease = undefined;
    lease = await ExecutionOwnerLease.acquire(path,logger);
    db = new Database(path); migrate(db,logger); lease.register(db); initializeContextualSchema(db,lease);
    const reopened = new SqliteContextualExportAuthority(db,lease,logger);
    const reopenedWorker = new RunWorker({db,...sources,executionOwner:lease});
    let observations = 0;
    const replay = await reopened.finalizeExport(runId,async () => { observations++; throw new Error("Unexpected native observation"); },
      reopenedWorker);
    expect(replay).toMatchObject({state:"completed",replayed:true});
    expect(observations).toBe(0);
    expect(new SqliteAgenticExports(db,sources).report("user",runId)).toEqual(report);
    expect(knowledge()).toEqual(before);
    expect(db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
  } finally {
    db?.close(); lease?.release(); rmSync(dir,{recursive:true,force:true});
  }
},15000);

async function lifecycleFixture(action: (f: {
  db:Database; authority:SqliteContextualExportAuthority; worker:RunWorker; reads:ContextualExportReads; exports:SqliteAgenticExports;
  invoke:(capability:string,args:object,callId?:string,assistantId?:string) => Promise<Response>; native:ContextualExportNativeSnapshot;
}) => Promise<void>) {
  const dir = mkdtempSync(join("/tmp/opencode","contextual-finalize-")), path = join(dir,"owned.sqlite");
  let lease: ExecutionOwnerLease | undefined, db:Database | undefined;
  try {
    lease = await ExecutionOwnerLease.acquire(path,logger);
    db = new Database(path); migrate(db,logger); lease.register(db); initializeContextualSchema(db,lease);
    new SqliteStore(db).saveThought({id:"owned-source",text:"Synthetic source thought",title:"Owned source",titleAuthor:"user",
      author:"user",kind:"captured-original",createdAt:"2030-01-01T00:00:00.000Z",origin:"fixture",parentId:null,sourceIds:[]});
    const authority = new SqliteContextualExportAuthority(db,lease,logger);
    const worker = new RunWorker({db,...sources,executionOwner:lease});
    const reads = new ContextualExportReads(db,authority,logger,id => worker.allowsContextualCallback(id));
    const app = new Hono(); app.route("/",createContextualToolsRoute({credential:token,reads,logger}));
    const invoke = async (capability:string,args:object,callId = "report-call",assistantId = "report-assistant") => app.request("/internal/contextual-tools/invoke",{method:"POST",
      headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},
      body:JSON.stringify({rootSessionId:root,assistantMessageId:assistantId,toolCallId:callId,capability,arguments:args})});
    const admission = authority.prepareAdmission({runId,rootSessionId:root,inputId,input,
      createdAt:"2030-01-01T00:00:00.000Z",intent:{request:"Owned report request"},nativeBinding:{serviceUrl}});
    authority.confirmAdmission({...admission,source:"native-ack"});
    const messages: NativeMessage[] = [
      {id:inputId,type:"user",text:input,time:{created:1}},
      {id:"report-assistant",type:"assistant",time:{created:2,completed:3},content:[],finish:"tool-calls",
        hasTools:true,tools:[{callId:"report-call",name:names.submit_report,status:"completed"}]},
      {id:"owned-final",type:"assistant",time:{created:4,completed:5},content:[],finish:"stop"},
      {id:"owned-idle",type:"idle",time:{created:6},outcome:"succeeded"},
    ];
    const native: ContextualExportNativeSnapshot = {serviceUrl,parentSessionId:null,
      session:{id:root,permissions:contextualExportNativePermissions,metadata:{owner:"thoughtloom",runId,protocolVersion:"contextual-v1"}},
      effectiveToolNames:Object.values(names),messages,inbox:[],active:{}};
    await action({db,authority,worker,reads,exports:new SqliteAgenticExports(db,sources),invoke,native});
  } finally { db?.close(); lease?.release(); rmSync(dir,{recursive:true,force:true}); }
}

test("owned successful stop without a staged report is invalid and does not publish", async () => lifecycleFixture(async f => {
  const messages: NativeMessage[] = [
    {id:inputId,type:"user",text:input,time:{created:1}},
    {id:"owned-final",type:"assistant",time:{created:2,completed:3},content:[],finish:"stop"},
    {id:"owned-idle",type:"idle",time:{created:4},outcome:"succeeded"},
  ];
  expect(await f.authority.finalizeExport(runId,async () => ({...f.native,messages}),f.worker))
    .toEqual({state:"invalid"});
  expect(f.exports.report("user",runId)).toBeNull();
  expect(f.db.query("SELECT * FROM contextual_export_publications WHERE run_id=?").all(runId)).toEqual([]);
}));

test("owned successful turn can publish after an earlier proven no-effect report refusal", async () => lifecycleFixture(async f => {
  const markdown = "# Corrected report\r\n\r\n```ts\r\nconst x = 1;\r\n```\r\n";
  const args = {markdown,source_ids:["owned-source"]};
  const refused = await f.invoke("submit_report",args,"early-report","early-assistant");
  expect(refused.status).toBe(409);
  const refusal = await refused.text();
  expect(refusal).not.toContain(markdown);
  expect(JSON.parse(refusal)).toEqual({error:"unavailable"});
  expect(f.db.query("SELECT * FROM contextual_report_stages WHERE run_id=?").all(runId)).toEqual([]);
  const read = await f.invoke("readThought",{id:"owned-source"},"read-call","read-assistant");
  expect(read.status).toBe(200);
  f.reads.recordAssembledContext({rootSessionId:root,inputId,assemblyId:"owned-assembly",
    results:[{assistantMessageId:"read-assistant",toolCallId:"read-call",output:await read.text()}]});
  const staged = await f.invoke("submit_report",args,"corrected-report","corrected-assistant");
  expect(staged.status).toBe(200);
  expect(await staged.json()).toEqual({type:"report-staged"});
  const messages: NativeMessage[] = [
    {id:inputId,type:"user",text:input,time:{created:1}},
    {id:"early-assistant",type:"assistant",time:{created:2,completed:3},content:[],finish:"tool-calls",hasTools:true,
      tools:[{callId:"early-report",name:names.submit_report,status:"error"}]},
    {id:"read-assistant",type:"assistant",time:{created:4,completed:5},content:[],finish:"tool-calls",hasTools:true,
      tools:[{callId:"read-call",name:names.readThought,status:"completed"}]},
    {id:"corrected-assistant",type:"assistant",time:{created:6,completed:7},content:[],finish:"tool-calls",hasTools:true,
      tools:[{callId:"corrected-report",name:names.submit_report,status:"completed"}]},
    {id:"owned-final",type:"assistant",time:{created:8,completed:9},content:[],finish:"stop"},
    {id:"owned-idle",type:"idle",time:{created:10},outcome:"succeeded"},
  ];
  expect(await f.authority.finalizeExport(runId,async () => ({...f.native,messages}),f.worker)).toMatchObject({state:"completed",replayed:false});
  const report = f.exports.report("user",runId);
  expect(report?.markdown).toBe(`${markdown}\n\n## Sources\n\nRecorded thought identities and attribution (not endorsement):\n\n- Owned source: ID: \`"owned-source"\`; thought author: user; kind: captured-original.\n`);
  expect(f.db.query("SELECT COUNT(*) AS n FROM contextual_export_publications WHERE run_id=?").get(runId)).toEqual({n:1});
  expect(f.db.query("SELECT * FROM contextual_revocations WHERE run_id=?").all(runId)).toEqual([]);
  expect(f.db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
  expect(f.db.query("SELECT * FROM run_context WHERE run_id=? AND full_read=1").all(runId)).toEqual([]);
}));

test("a refused report occurrence cannot be promoted after its missing witness arrives", async () => lifecycleFixture(async f => {
  const args = {markdown:"# Corrected report",source_ids:["owned-source"]};
  expect((await f.invoke("submit_report",args,"early-report","early-assistant")).status).toBe(409);
  const read = await f.invoke("readThought",{id:"owned-source"},"read-call","read-assistant");
  expect(read.status).toBe(200);
  f.reads.recordAssembledContext({rootSessionId:root,inputId,assemblyId:"owned-assembly",
    results:[{assistantMessageId:"read-assistant",toolCallId:"read-call",output:await read.text()}]});
  expect((await f.invoke("submit_report",args,"early-report","early-assistant")).status).toBe(409);
  expect(f.db.query("SELECT * FROM contextual_report_stages WHERE run_id=?").all(runId)).toEqual([]);
  expect((await f.invoke("submit_report",args,"corrected-report","corrected-assistant")).status).toBe(200);
}));

test("owned root with extra effective tool revokes fresh and replayed callbacks before a stage", async () => lifecycleFixture(async f => {
  const read = await f.invoke("readThought",{id:"owned-source"},"read-call");
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({type:"thought",thought:{id:"owned-source"}});
  const unsafe = {...f.native,effectiveToolNames:[...f.native.effectiveToolNames,"shell"]};
  expect(await f.authority.finalizeExport(runId,async () => unsafe,f.worker)).toEqual({state:"quarantined"});
  const replay = await f.invoke("readThought",{id:"owned-source"},"read-call");
  const fresh = await f.invoke("readThought",{id:"owned-source"},"fresh-call");
  expect([replay.status,fresh.status]).toEqual([409,409]);
  expect(f.db.query("SELECT reason FROM contextual_revocations WHERE run_id=?").get(runId)).toEqual({reason:"ownership-conflict"});
  expect(f.exports.report("user",runId)).toBeNull();
}));

test("owned root with extra tool and a later foreign input permanently revokes callbacks", async () => lifecycleFixture(async f => {
  const read = await f.invoke("readThought",{id:"owned-source"},"read-call");
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({type:"thought",thought:{id:"owned-source"}});
  const messages: NativeMessage[] = [
    {id:inputId,type:"user",text:input,time:{created:1}},
    {id:"foreign-input",type:"user",text:"Unexpected input",time:{created:2}},
  ];
  const unsafe = {...f.native,messages,effectiveToolNames:[...f.native.effectiveToolNames,"shell"]};
  expect(await f.authority.finalizeExport(runId,async () => unsafe,f.worker)).toEqual({state:"quarantined"});
  const replay = await f.invoke("readThought",{id:"owned-source"},"read-call");
  const fresh = await f.invoke("readThought",{id:"owned-source"},"fresh-call");
  expect([replay.status,fresh.status]).toEqual([409,409]);
  expect(f.db.query("SELECT reason FROM contextual_revocations WHERE run_id=?").get(runId)).toEqual({reason:"ownership-conflict"});
  expect(f.exports.report("user",runId)).toBeNull();
}));

test("unattributable service or root does not revoke the owned run", async () => lifecycleFixture(async f => {
  for (const snapshot of [{...f.native,serviceUrl:"http://127.0.0.1:44998"},
    {...f.native,session:{...f.native.session,id:"different-root"}}]) {
    expect(await f.authority.finalizeExport(runId,async () => snapshot,f.worker)).toEqual({state:"quarantined"});
    expect(f.db.query("SELECT * FROM contextual_revocations WHERE run_id=?").all(runId)).toEqual([]);
  }
  expect((await f.invoke("readThought",{id:"owned-source"},"read-call")).status).toBe(200);
  expect((await f.invoke("submit_report",{markdown:"# Owned report",source_ids:[]})).status).toBe(200);
  const messages: NativeMessage[] = [
    {id:inputId,type:"user",text:input,time:{created:1}},
    {id:"report-assistant",type:"assistant",time:{created:2,completed:3},content:[],finish:"tool-calls",hasTools:true,
      tools:[{callId:"read-call",name:names.readThought,status:"completed"},{callId:"report-call",name:names.submit_report,status:"completed"}]},
    {id:"owned-final",type:"assistant",time:{created:4,completed:5},content:[],finish:"stop"},
    {id:"owned-idle",type:"idle",time:{created:6},outcome:"succeeded"},
  ];
  expect(await f.authority.finalizeExport(runId,async () => ({...f.native,messages}),f.worker))
    .toMatchObject({state:"completed",replayed:false});
  expect(f.exports.report("user",runId)?.markdown).toContain("# Owned report");
}));

test("local Stop joins an entered contextual native observation before committing its receipt", async () => lifecycleFixture(async f => {
  expect((await f.invoke("submit_report",{markdown:"# Synthetic staged report",source_ids:[]})).status).toBe(200);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let observations = 0;
  const pending = f.authority.finalizeExport(runId,async () => {
    observations++; entered.resolve(); await release.promise; return f.native;
  },f.worker);
  const settledObservation = pending.then(() => "completed",() => "refused");
  const target = {type:"run",id:runId} as const;
  const stops = new SqliteLocalWorkStops(f.db,sources);
  const snapshot = stops.snapshot(target);
  if (!snapshot) throw new Error("Expected local-stop identity");
  const plan = stops.prepare(target,"owned-joined-stop",snapshot.identity);
  let closing: Promise<ReturnType<typeof plan.commit>> | undefined;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([entered.promise,new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new Error("Native observation not entered")),2000);
    })]);
    closing = f.worker.stopLocalTracking(runId,plan.commit);
    void closing.then(() => {closed = true;},() => {closed = true;});
    expect(f.worker.allowsContextualCallback(runId)).toBe(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(f.db.query("SELECT * FROM local_work_stops WHERE run_id=?").all(runId)).toEqual([]);
    expect(f.db.query("SELECT status FROM runs WHERE id=?").get(runId)).toEqual({status:"running"});
  } finally {
    if (timer) clearTimeout(timer);
    release.resolve();
    await settledObservation;
    if (closing) await closing;
  }
  expect(await settledObservation).toBe("refused");
  expect(closing).toBeDefined();
  if (!closing) throw new Error("Local Stop was not entered");
  const stopped = await closing;
  expect(stopped).toMatchObject({replayed:false,receipt:{target,requestKey:"owned-joined-stop",
    identity:snapshot.identity,state:"local-tracking-stopped",remoteState:"unknown"}});
  expect(stops.prepare(target,"owned-joined-stop",snapshot.identity).commit()).toEqual({receipt:stopped.receipt,replayed:true});
  expect(observations).toBe(1);
  expect(f.exports.report("user",runId)).toBeNull();
  expect(f.db.query("SELECT * FROM contextual_export_publications WHERE run_id=?").all(runId)).toEqual([]);
  expect(f.db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
}));

test("Stop during held native observation fences the staged report before publication", async () => lifecycleFixture(async f => {
  expect((await f.invoke("submit_report",{markdown:"# Synthetic staged report",source_ids:[]})).status).toBe(200);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const pending = f.authority.finalizeExport(runId,async () => { entered.resolve(); await release.promise; return f.native; },
    f.worker);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([entered.promise,new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new Error("Native observation not entered")),2000);
    })]);
    expect(new SqliteAgentRuns(f.db,sources).stop(runId)).toMatchObject({status:"interrupted"});
  } finally { if (timer) clearTimeout(timer); release.resolve(); }
  await expect(pending).rejects.toThrow();
  expect(f.exports.report("user",runId)).toBeNull();
  expect(f.db.query("SELECT * FROM contextual_export_publications WHERE run_id=?").all(runId)).toEqual([]);
  expect(f.db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
}));
