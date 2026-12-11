import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertSearchCleanupSessionBinding } from "../src/agent/binding";
import type { NativeMessage } from "../src/agent/opencode-adapter";
import { reconcileSearchCancellation } from "../src/agent/search-cancellation";
import { searchHistoryFacts } from "../src/agent/search-cleanup-history";
import { nativeWorkflowDigest, nativeWorkflowProtocol, type NativeWorkflowOccurrence, type NativeWorkflowResultWitness } from "../src/domain/native-workflow-tools";
import { createLogger } from "../src/logging";
import { ExecutionOwnerLease } from "../src/storage/execution-owner";
import { SqliteNativeWorkflowTools } from "../src/storage/native-workflow-tools";
import { admitNativeWorkflowTools, nativeSearchClockIssueTable, nativeWorkflowOwnedTables, sealNativeWorkflowInitialThoughts } from "../src/storage/native-workflow-tools-schema";
import { readRun } from "../src/storage/run-record";
import { SqliteSearchCleanup } from "../src/storage/search-cleanup";
import { SqliteSearchRetention } from "../src/storage/search-retention";
import { SqliteSearchToolActions, searchReplyTool, searchToolNames } from "../src/storage/search-tool-actions";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";
import { knowledge, ScriptedClient } from "./agentic-search-capability-fixture";

const logger = createLogger("error",() => {});
const now = () => "2030-01-01T12:00:03.000Z";
const url = "https://fixture.invalid";
const nativeInput = "PRIVATE-QUESTION-CONTENT";
const privateReply = "PRIVATE-ASSISTANT-REPLY";
const privateRationale = "PRIVATE-DISCOVERY-RATIONALE";

async function fixture(action: (db: Database, store: SqliteStore, lease: ExecutionOwnerLease, id: () => string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join("/tmp/opencode","search-native-purge-")), path = join(dir,"owned.sqlite");
  const lease = await ExecutionOwnerLease.acquire(path,logger), db = new Database(path);
  try {
    migrate(db,logger); lease.register(db);
    let sequence = 0;
    await action(db,new SqliteStore(db),lease,() => `fixture-${++sequence}`);
  } finally {
    db.close(); lease.release(); rmSync(dir,{recursive:true,force:true});
  }
}

function admit(db: Database, store: SqliteStore, id: () => string) {
  const sources = {id,now,logger}, sessions = store.searchSessions(sources);
  store.saveThought({id:"target",text:"PRIVATE-THOUGHT-FULL-TEXT",title:null,titleAuthor:null,author:"user",kind:"captured-original",
    createdAt:now(),origin:"fixture",parentId:null,sourceIds:[]});
  const {session} = sessions.create("user","session",{});
  const composer = sessions.openComposer("user",session.id);
  const {run:{id:runId}} = sessions.admitTurn("user",session.id,"turn",{text:nativeInput,startingThoughtIds:[],
    requestClock:{at:now(),timeZone:"UTC"},composerId:composer.composerId,contextToken:composer.contextToken});
  immediate(db,() => admitNativeWorkflowTools(db,runId,searchToolNames,false));
  const run = readRun(db,runId);
  if (!run) throw new Error("Missing admitted Search run");
  return {sources,sessions,session,run};
}

function enter(db: Database, lease: ExecutionOwnerLease, owned: ReturnType<typeof admit>) {
  const {run,sources} = owned, {promptId,sessionId,id:runId} = run;
  const broker = new SqliteNativeWorkflowTools(db,new SqliteSearchToolActions(db,sources),logger);
  immediate(db,() => {
    db.run("UPDATE run_steps SET input=? WHERE run_id=?",[nativeInput,runId]);
    sealNativeWorkflowInitialThoughts(db,{runId,generation:0},promptId,[]);
    db.run(`INSERT INTO agent_bindings(run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version,execution_owner_id)
      SELECT ?,?,?,'/owned','{"providerID":"fixture","id":"model"}',permissions_json,1,? FROM native_workflow_tool_runs WHERE run_id=?`,
      [runId,sessionId,url,lease.id,runId]);
    broker.acknowledgeProtection({runId,generation:0});
    db.run("UPDATE run_steps SET state='submitting',submit_owner=? WHERE run_id=?",[lease.id,runId]);
    db.run("UPDATE runs SET status='running' WHERE id=?",[runId]);
  });
  const key = {sessionId,promptId};
  const guard = (id: string) => { if (id !== runId) throw new Error("Unexpected run"); };
  const occurrences: NativeWorkflowOccurrence[] = [];
  function call(ordinal: number, tool: string, args: unknown, results: readonly NativeWorkflowResultWitness[] = []): NativeWorkflowResultWitness {
    const requestId = `request-${ordinal}`, messageId = `message-${ordinal}`, toolCallId = `call-${ordinal}`;
    expect(broker.authorize({...key,requestId,results},url,guard)).toBe(true);
    const content = broker.invoke({...key,requestId,messageId,toolCallId,tool,arguments:args},url,guard);
    if (content === null) throw new Error("Native tool returned no content");
    expect(JSON.parse(content)).not.toMatchObject({ok:false});
    occurrences.push({messageId,toolCallId,name:tool,state:"completed"});
    return {messageId,toolCallId,contentSha256:nativeWorkflowDigest(content)};
  }
  const full = call(0,"thoughtloom_read_thought",{id:"target"});
  call(1,"thoughtloom_add_discovery",{thoughtId:"target",why:privateRationale,evidenceThoughtIds:[]},[full]);
  return {call,full,occurrences,
    holdAuthorized: () => {
      const late = {...key,requestId:"late-request",messageId:"late-message",toolCallId:"late-call",tool:"thoughtloom_read_thought",arguments:{id:"target"}};
      expect(broker.authorize({...key,requestId:late.requestId,results:[]},url,guard)).toBe(true);
      return () => broker.invoke(late,url,guard);
    },
    settle:() => broker.settle({runId,generation:0},sessionId,url,promptId,{outcome:"succeeded",publicationReady:true,occurrences})};
}

function expectErased(db: Database, runId: string, sessionId: string): void {
  for (const table of [...nativeWorkflowOwnedTables,"run_steps","agent_bindings","search_turns","search_messages","search_discovery_native_origins"]) {
    expect(db.query(`SELECT 1 FROM ${table} WHERE run_id=?`).get(runId)).toBeNull();
  }
  expect(db.query("SELECT id FROM runs WHERE id=?").get(runId)).toBeNull();
  expect(db.query("SELECT id FROM search_discoveries WHERE session_id=?").get(sessionId)).toBeNull();
  expect(db.query("SELECT title,deleted_at FROM search_sessions WHERE id=?").get(sessionId)).toEqual({title:null,deleted_at:now()});
  expect(db.query("SELECT id FROM thoughts WHERE id='target'").get()).toEqual({id:"target"});
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}

test("Delete erases a native Search admission that was never bound or submitted", async () => fixture((db,store,_lease,id) => {
  const {run,session,sessions} = admit(db,store,id);
  expect(db.query("SELECT protected FROM native_workflow_tool_runs WHERE run_id=?").get(run.id)).toEqual({protected:0});
  sessions.delete("user",session.id);
  expectErased(db,run.id,session.id);
  expect(db.query("SELECT 1 FROM search_native_cleanup WHERE run_id=?").get(run.id)).toBeNull();
}));

test("Delete erases a settled native Search reply and discovery, including their receipt journal", async () => fixture((db,store,lease,id) => {
  const owned = admit(db,store,id), work = enter(db,lease,owned), {run,session,sources} = owned;
  const anchor = {clock:{at:now(),timeZone:"UTC"},daemonObservedAt:now()};
  const clockContext = {requestAnchor:anchor,observedNow:{...anchor,daemonNow:now(),ageMs:0,source:"last-reported",
    clientMinusDaemonMs:0,offsetBasis:"apparent-including-transit-delay",backwardClockDiscontinuity:false}};
  db.run(`INSERT INTO ${nativeSearchClockIssueTable}(run_id,request_id,clock_context_json) VALUES (?,?,?)`,
    [run.id,"request-0",JSON.stringify(clockContext)]);
  expect(db.query(`SELECT clock_context_json FROM ${nativeSearchClockIssueTable} WHERE run_id=?`).get(run.id))
    .toEqual({clock_context_json:JSON.stringify(clockContext)});
  work.call(2,searchReplyTool,{reply:privateReply,disposition:"done",sourceThoughtIds:["target"]},[work.full]);
  expect(work.settle()).toBe("completed");
  expect(db.query("SELECT why FROM search_discoveries WHERE added_run_id=?").get(run.id)).toEqual({why:privateRationale});
  expect(db.query("SELECT text FROM search_messages WHERE run_id=? AND role='assistant'").get(run.id)).toEqual({text:privateReply});
  const retired: string[] = [];
  const retention = SqliteSearchRetention.forWorker(db,lease,ids => retired.push(...ids),logger);
  const beforeDelete = knowledge(db);
  store.searchSessions(sources,retention).delete("user",session.id);
  expect(retired).toEqual([run.id]);
  expectErased(db,run.id,session.id);
  expect(knowledge(db)).toEqual(beforeDelete);
  expect(JSON.stringify(db.query("SELECT * FROM search_native_cleanup WHERE run_id=?").all(run.id))).not.toContain(now());
}));

function interruptedHistory(promptId: string, occurrences: readonly NativeWorkflowOccurrence[]): NativeMessage[] {
  return [
    {type:"user",id:promptId,time:{created:1},text:nativeInput},
    ...occurrences.map((call,index): NativeMessage => ({type:"assistant",id:call.messageId,time:{created:2+index,completed:2+index},
      content:[],finish:"tool-calls",hasTools:true,toolCalls:[{id:call.toolCallId,name:call.name,state:call.state}]})),
    {type:"idle",id:"ended",time:{created:8},outcome:"interrupted"},
  ];
}

test.each(["retained","rowless"] as const)("%s native Search cleanup can settle after an incomplete tool observation with an idle", async mode =>
  fixture((db,store,lease,id) => {
    const owned = admit(db,store,id), work = enter(db,lease,owned), {run,session,sources,sessions} = owned;
    sessions.stopSearchRun("user",run.id);
    if (mode === "rowless") {
      const retention = SqliteSearchRetention.forWorker(db,lease,() => {},logger);
      store.searchSessions(sources,retention).delete("user",session.id);
      expectErased(db,run.id,session.id);
    }
    const cleanup = new SqliteSearchCleanup(db,lease,logger), identity = cleanup.prepare(run.id);
    if (!identity) throw new Error("Missing native Stop cleanup identity");
    expect(cleanup.drained(identity)).toBe(true);
    const observe = (occurrences: readonly NativeWorkflowOccurrence[]) => searchHistoryFacts(identity,interruptedHistory(run.promptId,occurrences),[],{});
    const partial = observe(work.occurrences.slice(0,-1));
    expect(partial.terminal).toBe(false);
    cleanup.observed(identity,{...partial,state:"pending"});
    const pending = db.query<{state:string;admission_state:string;evidence_json:string},[string]>(
      "SELECT state,admission_state,evidence_json FROM search_native_cleanup WHERE run_id=?").get(run.id);
    expect(pending).toMatchObject({state:"pending",admission_state:"admitted"});
    if (mode === "retained") {
      // An earlier build could already have written this unverified certificate. It is not authoritative.
      db.run(`UPDATE search_native_cleanup SET evidence_json=json_insert(evidence_json,'$.prompts[0]',json(?)) WHERE run_id=?`,
        [JSON.stringify({promptId:run.promptId,inputSha256:nativeWorkflowDigest(nativeInput),userMessageId:run.promptId,
          assistantMessageId:work.occurrences[0]?.messageId,idleMessageId:"ended",outcome:"interrupted"}),run.id]);
    }
    const full = observe(work.occurrences);
    expect(full.terminal).toBe(true);
    cleanup.observed(identity,{...full,state:"terminal"});
    expect(JSON.parse(pending?.evidence_json ?? "null")).toMatchObject({
      admissions:[{promptId:run.promptId}],prompts:[],inboxEmpty:true,inactive:true,
    });
    const terminal = db.query<{state:string;evidence_json:string},[string]>(
      "SELECT state,evidence_json FROM search_native_cleanup WHERE run_id=?").get(run.id);
    expect(terminal?.state).toBe("settled");
    expect(JSON.parse(terminal?.evidence_json ?? "null")).toMatchObject({
      prompts:[{promptId:run.promptId,assistantMessageId:work.occurrences.at(-1)?.messageId,idleMessageId:"ended"}],
    });
    if (mode === "retained") expect(db.query("SELECT cancellation_state FROM runs WHERE id=?").get(run.id)).toEqual({cancellation_state:"settled"});
  }));

test("an unverified idle blocks Search cleanup interruption without becoming a terminal certificate", async () => fixture(async (db,store,lease,id) => {
  const owned = admit(db,store,id), work = enter(db,lease,owned), {run,sessions} = owned;
  sessions.stopSearchRun("user",run.id);
  const cleanup = new SqliteSearchCleanup(db,lease,logger), identity = cleanup.prepare(run.id);
  if (!identity) throw new Error("Missing native Stop cleanup identity");
  expect(cleanup.drained(identity)).toBe(true);
  const {binding} = identity;
  const client = new ScriptedClient(() => { throw new Error("Cleanup must not prompt"); });
  client.sessions.set(binding.sessionId,{id:binding.sessionId,agent:binding.workflowAgent,location:binding.location,model:binding.model,
    permissions:binding.permissions,metadata:{owner:"thoughtloom",runId:run.id,protocolVersion:"1",transport:nativeWorkflowProtocol}});
  const partial = interruptedHistory(run.promptId,work.occurrences.slice(0,-1));
  client.historyPage = async input => {
    expect(input.exportTools).toBe(true);
    return {data:partial,cursor:{}};
  };
  client.activeSessions.add(binding.sessionId);
  const facts = searchHistoryFacts(identity,partial,[],{[binding.sessionId]:{}});
  expect(facts).toMatchObject({terminal:false,whollyOwned:true,terminalBoundaryCount:1,prompts:[]});
  const observed = await reconcileSearchCancellation(client,identity,() => cleanup.authorize(identity),
    session => assertSearchCleanupSessionBinding(run.id,binding,session),logger);
  expect(observed).toMatchObject({state:"pending",prompts:[],inactive:false});
  expect(client.interrupts).toEqual([]);
}));

test("purged native Search keeps only the sealed receipt identities and refuses a terminal history with unknown execution", async () => fixture((db,store,lease,id) => {
  const owned = admit(db,store,id), work = enter(db,lease,owned), {run,session,sources} = owned;
  const retention = SqliteSearchRetention.forWorker(db,lease,() => {},logger);
  store.searchSessions(sources,retention).delete("user",session.id);
  expectErased(db,run.id,session.id);
  const cleanup = new SqliteSearchCleanup(db,lease,logger), identity = cleanup.prepare(run.id);
  if (!identity) throw new Error("Missing rowless cleanup identity");
  expect(cleanup.drained(identity)).toBe(true);
  expect(identity.manifestJson).toContain("call-1");
  for (const privateContent of [nativeInput,privateRationale,privateReply,"PRIVATE-THOUGHT-FULL-TEXT"]) {
    expect(identity.manifestJson).not.toContain(privateContent);
  }
  const observe = (occurrences: readonly NativeWorkflowOccurrence[]) => searchHistoryFacts(identity,interruptedHistory(run.promptId,occurrences),[],{});
  expect(observe(work.occurrences.slice(0,-1)).terminal).toBe(false);
  expect(observe([...work.occurrences,{messageId:"foreign-message",toolCallId:"unknown-call",name:"thoughtloom_read_thought",state:"completed"}]).terminal).toBe(false);
  expect(() => observe([...work.occurrences,{messageId:"foreign-message",toolCallId:"shell-call",name:"shell",state:"completed"}])).toThrow();
  const facts = observe(work.occurrences);
  expect(facts.terminal).toBe(true);
  expect(() => cleanup.observed(identity,{...facts,state:"terminal",prompts:facts.prompts.map(prompt => ({...prompt,nativeOccurrences:undefined}))})).toThrow();
  cleanup.observed(identity,{...facts,state:"terminal"});
  expect(db.query("SELECT state FROM search_native_cleanup WHERE run_id=?").get(run.id)).toEqual({state:"settled"});
}));

test("a late refused tool fences a stale Stop cleanup identity and is sealed before Delete", async () => fixture((db,store,lease,id) => {
  const owned = admit(db,store,id), work = enter(db,lease,owned), {run,session,sources,sessions} = owned;
  const invokeLate = work.holdAuthorized();
  sessions.stopSearchRun("user",run.id);
  const cleanup = new SqliteSearchCleanup(db,lease,logger);
  const old = cleanup.prepare(run.id);
  if (!old) throw new Error("Missing retained Stop cleanup identity");
  expect(old.manifestJson).not.toContain("late-call");
  expect(invokeLate()).toBeNull();
  expect(db.query("SELECT disposition,content FROM native_workflow_tool_receipts WHERE tool_call_id='late-call'").get())
    .toEqual({disposition:"refused-no-effect",content:null});
  expect(() => cleanup.drained(old)).toThrow("receipt identities changed");
  expect(() => db.run("UPDATE search_native_cleanup SET prompt_manifest_json=json_set(prompt_manifest_json,'$.fencedGeneration',0) WHERE run_id=?",[run.id]))
    .toThrow("identity immutable");
  const retention = SqliteSearchRetention.forWorker(db,lease,() => {},logger);
  store.searchSessions(sources,retention).delete("user",session.id);
  const fresh = cleanup.prepare(run.id);
  if (!fresh || fresh.manifest.version !== 2) throw new Error("Missing refreshed rowless native identity");
  expect(fresh.manifest.receiptIdentities.at(-1)).toEqual({messageId:"late-message",toolCallId:"late-call",tool:"thoughtloom_read_thought"});
  expect(fresh.manifest.fencedGeneration).toBe(old.manifest.fencedGeneration);
  expect(fresh.manifest.steps).toEqual(old.manifest.steps);
  expectErased(db,run.id,session.id);
  expect(cleanup.drained(fresh)).toBe(true);
}));
