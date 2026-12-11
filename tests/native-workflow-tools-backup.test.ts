import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentBinding } from "../src/agent/binding";
import { initialWorkerPrompt } from "../src/agent/worker-prompts";
import { initialIdeasPrompt } from "../src/agent/evolve-prompts";
import { captureBackup } from "../src/backup/capture";
import { decodeManifest } from "../src/backup/decode";
import { readSqlSnapshot, validateBytes } from "../src/backup/records";
import { restoreBackup } from "../src/backup/restore-staging";
import { nativeWorkflowAgent, nativeWorkflowDigest, nativeWorkflowPermissions, type NativeWorkflowActions, type NativeWorkflowResultWitness,
  type NativeWorkflowToolCall } from "../src/domain/native-workflow-tools";
import { RunFenceError, type Claim, type RunRecord } from "../src/domain/run";
import { createLogger } from "../src/logging";
import { SqliteAgentBindings } from "../src/storage/agent-binding";
import { SqliteNativeWorkflowTools } from "../src/storage/native-workflow-tools";
import { admitNativeWorkflowTools } from "../src/storage/native-workflow-tools-schema";
import { SqliteRunOperations } from "../src/storage/run-operations";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { SqliteRunRepository } from "../src/storage/run";
import { readRun } from "../src/storage/run-record";
import { SqliteSearchToolActions } from "../src/storage/search-tool-actions";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";
import { SqliteEvolveExecution } from "../src/storage/evolve-execution";
import { SqliteEvolveSessions } from "../src/storage/evolve-sessions";
import { SqliteWeaveEvolveToolActions } from "../src/storage/weave-evolve-tool-actions";
import { SqliteScheduledTitles } from "../src/storage/title-scheduling";

const logger = createLogger("error",() => {});
const now = () => "2031-01-02T03:04:05.000Z", url = "http://127.0.0.1:44998";
let next = 0;
const sources = {id:() => `fixture-${++next}`,sessionId:() => `ses_fixture_${++next}`,promptId:() => `msg_fixture_${++next}`,now,logger};
const guard = () => {};

function enter(db: Database, run: RunRecord, actions: NativeWorkflowActions, prepare?: (claim: Claim,binding: AgentBinding) => void) {
  const workflowAgent = nativeWorkflowAgent(run);
  if (workflowAgent === null) throw new Error("Missing test workflow profile");
  immediate(db,() => admitNativeWorkflowTools(db,run.id,actions.tools(run),run.kind !== "search"));
  const binding: AgentBinding = {sessionId:run.sessionId,serviceUrl:url,location:{directory:"/owned/guard"},
    model:{providerID:"owned-provider",id:"owned-model"},permissions:nativeWorkflowPermissions(actions.tools(run),run.kind !== "search"),
    protocolVersion:1,workflowAgent};
  const runs = new SqliteRunRepository(db,sources), claim = runs.claim(run.id), bindings = new SqliteAgentBindings(db,logger);
  if (prepare) prepare(claim,binding);
  else new SqliteRunWorkerState(db,sources).prepareInitial(claim,context => initialWorkerPrompt(context,binding));
  const step = db.query<{input: string | null},[string]>("SELECT input FROM run_steps WHERE run_id=?").get(run.id);
  if (!step || step.input === null) throw new Error("Missing synthetic native workflow prompt");
  bindings.bind(run.id,binding,claim);
  const tools = new SqliteNativeWorkflowTools(db,actions,logger);
  tools.acknowledgeProtection(claim);
  bindings.assertActive(claim,{promptId:run.promptId,input:step.input},"submit");
  const calls: NativeWorkflowToolCall[] = [];
  const invoke = (tool: string,args: unknown,results: readonly NativeWorkflowResultWitness[] = []) => {
    const key = {sessionId:run.sessionId,promptId:run.promptId,requestId:`req-${calls.length}`};
    expect(tools.authorize({...key,results},url,guard)).toBe(true);
    const call = {...key,messageId:`msg-${calls.length}`,toolCallId:`call-${calls.length}`,tool,arguments:args};
    const content = tools.invoke(call,url,guard);
    if (content === null) throw new Error("Missing synthetic native tool result");
    expect(JSON.parse(content)).not.toMatchObject({ok:false});
    calls.push(call);
    return {call,content,witness:{messageId:call.messageId,toolCallId:call.toolCallId,contentSha256:nativeWorkflowDigest(content)}};
  };
  const settle = () => tools.settle(claim,run.sessionId,url,run.promptId,{outcome:"succeeded",publicationReady:true,
    occurrences:calls.map(({messageId,toolCallId,tool}) => ({messageId,toolCallId,name:tool,state:"completed"}))});
  return {invoke,settle,claim};
}

function woven(db: Database, subject: string) {
  new SqliteStore(db).saveThought({id:subject,text:"Owned original",title:"Owned title",titleAuthor:"user",author:"user",
    kind:"captured-original",createdAt:now(),origin:"test",parentId:null,sourceIds:[]});
  const actions = new SqliteWeaveEvolveToolActions(db,sources), ops = new SqliteRunOperations(db,sources);
  const run = ops.admitWeave("user",{subjectId:subject,triggerId:"owned-weave"});
  const entered = enter(db,run,actions);
  const interpretation = entered.invoke("thoughtloom_interpretation",{text:"Owned interpretation",sourceIds:[subject]});
  expect(JSON.parse(interpretation.content)).toMatchObject({type:"interpretation",thought:{parentId:subject,text:"Owned interpretation"}});
  const publish = entered.invoke("thoughtloom_complete_weave",{reply:"Owned final reply"},[interpretation.witness]);
  expect(publish.content).toContain("staged");
  return {run,claim:entered.claim,publish:publish.call,settle:entered.settle};
}

test("completed native scheduled title survives logical-14 backup and restore", async () => {
  const root = await mkdtemp(join("/tmp/opencode","native-title-backup-"));
  try {
    const databasePath = join(root,"owned.sqlite"), outputDirectory = join(root,"output");
    await mkdir(outputDirectory,{mode:0o700});
    const db = new Database(databasePath);
    let runId: string, receipts: unknown[];
    try {
      db.exec("PRAGMA journal_mode=WAL");
      migrate(db,logger);
      new SqliteStore(db).saveThought({id:"untitled",text:"Owned title candidate",title:null,titleAuthor:null,author:"user",
        kind:"captured-original",createdAt:now(),origin:"fixture",parentId:null,sourceIds:[]});
      const batch = new SqliteScheduledTitles(db,sources).admitDueBatch(now(),true);
      if (batch.kind !== "admitted" || !batch.runIds[0]) throw new Error("Expected scheduled title run");
      runId = batch.runIds[0];
      const run = readRun(db,runId);
      if (!run) throw new Error("Missing scheduled title run");
      const entered = enter(db,run,new SqliteWeaveEvolveToolActions(db,sources));
      const title = entered.invoke("thoughtloom_title_fill",{title:"Owned native title"});
      entered.invoke("thoughtloom_complete_weave",{reply:"Title saved"},[title.witness]);
      expect(entered.settle()).toBe("completed");
      expect(db.query("SELECT title,title_author FROM thought_titles WHERE thought_id='untitled'").get())
        .toEqual({title:"Owned native title",title_author:"ai"});
      expect(db.query("SELECT state,envelope_json FROM run_steps WHERE run_id=?").get(runId))
        .toEqual({state:"completed",envelope_json:null});
      expect(db.query("SELECT format FROM run_operation_receipts WHERE run_id=?").all(runId)).toEqual([{format:"native"}]);
      receipts = db.query("SELECT * FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal").all(runId);
      expect(receipts).toHaveLength(2);
    } finally { db.close(); }
    const backup = await captureBackup({databasePath,mediaDirectory:`${databasePath}.media`,outputDirectory,logger});
    expect(decodeManifest(await readFile(join(backup.snapshotDirectory,"manifest.json"))).appSchema).toBe("thoughtloom-logical-14");
    const restored = await restoreBackup({snapshotDirectory:backup.snapshotDirectory,targetDirectory:join(root,"restored"),restoredAt:now(),logger});
    const recovered = new Database(restored.databasePath,{readonly:true});
    try {
      expect(recovered.query("SELECT title,title_author FROM thought_titles WHERE thought_id='untitled'").get())
        .toEqual({title:"Owned native title",title_author:"ai"});
      expect(recovered.query("SELECT format FROM run_operation_receipts WHERE run_id=?").all(runId)).toEqual([{format:"native"}]);
      expect(recovered.query("SELECT * FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal").all(runId)).toEqual(receipts);
      expect(recovered.query("SELECT state,envelope_json FROM run_steps WHERE run_id=?").get(runId))
        .toEqual({state:"completed",envelope_json:null});
    } finally { recovered.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
},15000);

test("logical-14 validates native receipts, archives staged and published roles, and fences restored replay", async () => {
  const root = await mkdtemp(join("/tmp/opencode","native-workflow-backup-"));
  try {
    const databasePath = join(root,"owned.sqlite"), outputDirectory = join(root,"output");
    await mkdir(outputDirectory,{mode:0o700});
    const db = new Database(databasePath);
    let completed, staged;
    try {
      db.exec("PRAGMA journal_mode=WAL");
      migrate(db,logger);
      completed = woven(db,"owned-completed");
      staged = woven(db,"owned-staged");
      expect(completed.settle()).toBe("completed");
    } finally { db.close(); }
    const reader = new Database(databasePath,{readonly:true,safeIntegers:true});
    try {
      const snapshot = readSqlSnapshot(reader,() => {});
      validateBytes(snapshot);
      const broken = snapshot.tables.map(table => table.shape.name !== "native_workflow_tool_receipts" ? table :
        {...table,rows:table.rows.map(row => ({...row,values:{...row.values,content_sha256:{storage:"text" as const,bytes:new TextEncoder().encode("0".repeat(64))}}}))});
      expect(() => validateBytes({...snapshot,tables:broken})).toThrow();
    } finally { reader.close(); }
    const backup = await captureBackup({databasePath,mediaDirectory:`${databasePath}.media`,outputDirectory,logger});
    const manifest = decodeManifest(await readFile(join(backup.snapshotDirectory,"manifest.json")));
    expect(manifest.appSchema).toBe("thoughtloom-logical-14");
    expect(manifest.tables.filter(item => item.name.startsWith("native_workflow_tool_")).map(({name,rowCount}) => [name,rowCount])).toEqual([
      ["native_workflow_tool_receipts","4"],["native_workflow_tool_requests","4"],["native_workflow_tool_runs","2"],
    ]);
    const restored = await restoreBackup({snapshotDirectory:backup.snapshotDirectory,targetDirectory:join(root,"restored"),restoredAt:now(),logger});
    const recovered = new Database(restored.databasePath);
    try {
      migrate(recovered,logger);
      const runs = new SqliteRunRepository(recovered,sources);
      const tools = new SqliteNativeWorkflowTools(recovered,new SqliteWeaveEvolveToolActions(recovered,sources),logger);
      expect(runs.reply(completed.run.id)?.text).toBe("Owned final reply");
      expect(runs.reply(staged.run.id)).toBeNull();
      expect(tools.dispatch(staged.run.sessionId,url,guard)).toEqual({state:"inactive"});
      expect(tools.invoke(staged.publish,url,guard)).toBeNull();
      expect(() => tools.settle(staged.claim,staged.run.sessionId,url,staged.run.promptId,
        {outcome:"succeeded",publicationReady:true,occurrences:[]})).toThrow(RunFenceError);
      expect(recovered.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { recovered.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
},15000);

test("native Search discovery and Ideas save provenance validate without any run-step envelopes", async () => {
  const root = await mkdtemp(join("/tmp/opencode","native-provenance-"));
  try {
    const path = join(root,"owned.sqlite"), db = new Database(path), subject = "owned-source";
    try {
      migrate(db,logger);
      const store = new SqliteStore(db);
      store.saveThought({id:subject,text:"Owned source text",title:null,titleAuthor:null,author:"user",
        kind:"captured-original",createdAt:now(),origin:"fixture",parentId:null,sourceIds:[]});
      const search = store.searchSessions(sources), {session} = search.create("user","fixture-search",{}), composer = search.openComposer("user",session.id);
      const admitted = search.admitTurn("user",session.id,"fixture-question",{text:"What did I write?",startingThoughtIds:[],
        requestClock:{at:now(),timeZone:"UTC"},composerId:composer.composerId,contextToken:composer.contextToken});
      const searchRun = readRun(db,admitted.run.id);
      if (searchRun === null) throw new Error("Missing owned Search run");
      const investigation = enter(db,searchRun,new SqliteSearchToolActions(db,sources));
      const read = investigation.invoke("thoughtloom_read_thought",{id:subject});
      investigation.invoke("thoughtloom_add_discovery",{thoughtId:subject,why:"Owned discovery rationale",evidenceThoughtIds:[]},[read.witness]);
      investigation.invoke("thoughtloom_submit_search_reply",{reply:"One source.",disposition:"done",sourceThoughtIds:[subject]},[read.witness]);
      expect(investigation.settle()).toBe("completed");

      const ideas = new SqliteEvolveSessions(db,sources,true), conversation = ideas.create(subject);
      const thought = "Reuse makes repairs easier.";
      const turn = ideas.admit(conversation.id,"owned-idea",{text:thought,parentId:subject}).turn;
      const ideaRun = turn.runId === null ? null : readRun(db,turn.runId);
      if (ideaRun === null) throw new Error("Missing owned Ideas run");
      const saved = enter(db,ideaRun,new SqliteWeaveEvolveToolActions(db,sources),(claim,binding) =>
        new SqliteEvolveExecution(db,sources).prepare(claim,context => initialIdeasPrompt(context,binding)));
      const earlier = saved.invoke("thoughtloom_save_idea",{speaker:"user",text:thought,parentId:subject});
      saved.invoke("thoughtloom_submit_ideas_reply",{reply:"Repairable by design.",selections:[{speaker:"ai",text:"Repairable by design."}]},[earlier.witness]);
      expect(saved.settle()).toBe("completed");
      expect(db.query("SELECT COUNT(*) AS count FROM run_steps WHERE envelope_json IS NOT NULL OR result_json IS NOT NULL").get())
        .toEqual({count:0});
    } finally { db.close(); }
    const reader = new Database(path,{readonly:true,safeIntegers:true});
    try { validateBytes(readSqlSnapshot(reader,() => {})); }
    finally { reader.close(); }
  } finally { await rm(root,{recursive:true,force:true}); }
});
