import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NativeWorkflowRefusal, nativeWorkflowOperationId, nativeWorkflowPermissions, type NativeWorkflowAcceptedResult,
  type NativeWorkflowActionContext, type NativeWorkflowEffect, type NativeWorkflowJsonObject,
  type NativeWorkflowOccurrence, type NativeWorkflowToolCall } from "../src/domain/native-workflow-tools";
import { RunAdmissionService, RunFenceError } from "../src/domain/run";
import { protocolJson } from "../src/domain/run-protocol";
import { SqliteEvolveExecution } from "../src/storage/evolve-execution";
import { SqliteEvolveSessions } from "../src/storage/evolve-sessions";
import { SqliteNativeWorkflowTools } from "../src/storage/native-workflow-tools";
import { admitNativeWorkflowTools, readNativeWorkflowPolicy } from "../src/storage/native-workflow-tools-schema";
import { scopedRunVisibility } from "../src/storage/run-fences";
import { migrateRunReceipts } from "../src/storage/run-receipt-schema";
import { migrate } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";
import { SqliteWeaveEvolveToolActions } from "../src/storage/weave-evolve-tool-actions";
import { dailyReviewSetup } from "./fixtures/daily-review";

interface Invocation {
  apply(): NativeWorkflowEffect;
  accepted(effect: NativeWorkflowEffect): NativeWorkflowAcceptedResult;
}

function fixture(use: (f: ReturnType<typeof setup>) => void) {
  const db = new Database(":memory:");
  try { migrate(db); use(setup(db)); }
  finally { db.close(); }
}

function setup(db: Database) {
  const f = dailyReviewSetup(db);
  const actions = new SqliteWeaveEvolveToolActions(db,f.sources);
  const classic = new RunAdmissionService({...f.sources,repository:f.runs});
  const ideas = new SqliteEvolveSessions(db,f.sources,true);
  function start(runId: string, isIdeas = false) {
    const claim = f.runs.claim(runId);
    const initialThoughtIds: string[] = [];
    if (isIdeas) new SqliteEvolveExecution(db,f.sources).prepare(claim,context => protocolJson({kind:"ideas-job",context}));
    else f.state.prepareInitial(claim, context => {
      initialThoughtIds.push(...context.thoughts.map(thought => thought.id));
      return protocolJson({context});
    });
    const promptId = f.run(runId).promptId;
    f.runs.setStatus(claim,"submitting",undefined,promptId);
    let ordinal = 0;
    const base = () => ({run:f.run(runId),claim,promptId,initialThoughtIds,visible:scopedRunVisibility(f.rejection)});
    function invoke(tool: string, args: unknown, results: readonly NativeWorkflowAcceptedResult[] = []) {
      const own = ++ordinal;
      const key = {promptId,sessionId:f.run(runId).sessionId,requestId:`request-${own}`,messageId:`message-${own}`,toolCallId:`tool-${own}`,tool,arguments:args};
      const operationId = nativeWorkflowOperationId(runId,key);
      const apply = () => immediate(db,() => {
        const context: NativeWorkflowActionContext = {...base(),
          authority:{mode:"guarded",messageId:key.messageId,toolCallId:key.toolCallId,requestId:key.requestId},operationId,ordinal:own,results};
        return actions.invoke(context,tool,args);
      });
      const accepted = (effect: NativeWorkflowEffect): NativeWorkflowAcceptedResult =>
        ({tool,evidence:effect.evidence ?? null});
      return {apply,accepted,operationId};
    }
    function settle(staged?: {call: NativeWorkflowAcceptedResult; payload: NativeWorkflowJsonObject; verify: () => boolean}, succeeded = true) {
      return immediate(db,() => actions.settle({...base(),outcome:succeeded ? "succeeded" : "failed",staged:staged !== undefined,
        publication:staged && succeeded ? {...staged.call,payload:staged.payload,results:[],verify:staged.verify} : null}));
    }
    return {invoke,settle,promptId};
  }
  function startBroker(runId: string) {
    const run = f.run(runId), {sessionId,promptId} = run;
    const tools = actions.tools(run), service = "http://127.0.0.1:34343";
    const broker = new SqliteNativeWorkflowTools(db,actions,f.sources.logger);
    const guard = (id: string) => { if (id !== runId) throw new Error("Foreign fixture run"); };
    immediate(db,() => admitNativeWorkflowTools(db,runId,tools,false));
    const claim = f.runs.claim(runId);
    immediate(db,() => {
      if (run.kind === "evolve" && run.inputThoughtId === null) {
        new SqliteEvolveExecution(db,f.sources).prepare(claim,context => protocolJson({kind:"ideas-job",context}));
      } else {
        f.state.prepareInitial(claim,context => protocolJson({context}));
      }
      // The fixture supplies an exact saved fake service identity, not an operator service or credentials.
      db.run(`INSERT INTO agent_bindings (run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version)
        VALUES (?,?,?,?,?,?,1)`,[runId,sessionId,service,"/fixture",protocolJson({providerID:"fake",id:"fake"}),protocolJson(nativeWorkflowPermissions(tools,false))]);
    });
    broker.acknowledgeProtection(claim);
    f.runs.setStatus(claim,"submitting",undefined,promptId);
    let count = 0;
    const occurrences: NativeWorkflowOccurrence[] = [];
    function call(tool: string, args: unknown) {
      const i = ++count;
      const input: NativeWorkflowToolCall = {sessionId,promptId,requestId:`request-${i}`,messageId:`message-${i}`,toolCallId:`tool-${i}`,tool,arguments:args};
      expect(broker.authorize({sessionId,promptId,requestId:input.requestId,results:[]},service,guard)).toBe(true);
      const result = broker.invoke(input,service,guard);
      if (result !== null) occurrences.push({messageId:input.messageId,toolCallId:input.toolCallId,name:tool,state:"completed"});
      return {input,result,replay: (arguments_: unknown = input.arguments) => broker.invoke({...input,arguments:arguments_},service,guard)};
    }
    function settle(evidence = occurrences) {
      return broker.settle(claim,sessionId,service,promptId,{outcome:"succeeded",publicationReady:true,occurrences:evidence});
    }
    return {call,settle,promptId,occurrences};
  }
  return {...f,actions,classic,ideas,start,startBroker};
}

function stage(invocation: Invocation) {
  const effect = invocation.apply();
  if (!effect.publication) throw new Error("Completion tool did not stage a result");
  const original = protocolJson(effect.publication);
  const payload = {...effect.publication};
  return {call:invocation.accepted(effect),payload,verify:() => protocolJson(payload) === original};
}

test("native Weaver uses only full reads witnessed by this model request, not sibling callback exposures", () => fixture(f => {
  for (const id of ["root","source","hidden"]) f.seed(id);
  f.rejection.rejectThought("user","hidden");
  const run = f.ops.admitWeave("user",{subjectId:"root",triggerId:"test-capture"});
  const work = f.start(run.id);
  const read = work.invoke("thoughtloom_read_thought",{id:"source"});
  const evidence = read.accepted(read.apply());
  expect(JSON.parse(work.invoke("thoughtloom_read_thought",{id:"hidden"}).apply().content)).toEqual({type:"thought",thought:null});
  const args = {text:"A source-grounded interpretation.",sourceIds:["source"]};
  expect(() => work.invoke("thoughtloom_interpretation",args).apply()).toThrow(new NativeWorkflowRefusal("thought_not_witnessed"));
  expect(() => work.invoke("thoughtloom_development",{parentId:"root",...args},[evidence]).apply()).toThrow(new NativeWorkflowRefusal("tool_not_authorized"));
  const first = work.invoke("thoughtloom_interpretation",args,[evidence]);
  const firstId = first.apply().evidence?.thoughtId;
  expect(() => first.apply()).toThrow(new NativeWorkflowRefusal("operation_conflict")); // Broker replays instead of calling apply again.
  const second = work.invoke("thoughtloom_interpretation",{text:"A distinct interpretation.",sourceIds:[]});
  const secondId = second.apply().evidence?.thoughtId;
  expect(f.db.query(`SELECT operation_id AS operation, format FROM run_operation_receipts WHERE run_id=? ORDER BY rowid`).all(run.id))
    .toEqual([{operation:first.operationId,format:"native"},{operation:second.operationId,format:"native"}]);
  f.titles.setUser("user","root","Human title wins");
  expect(JSON.parse(work.invoke("thoughtloom_title_fill",{title:"Late generated title"}).apply().content)).toEqual({status:"unchanged",type:"title-fill"});
  const final = stage(work.invoke("thoughtloom_complete_weave",{reply:"A finished reply."}));
  expect(f.runs.reply(run.id)).toBeNull();
  expect(work.settle(final)).toBe("completed");
  expect(f.runs.reply(run.id)).toMatchObject({state:"complete",thoughtIds:["root",firstId,secondId]});
  expect(f.steps.steps(run.id)).toEqual([expect.objectContaining({promptId:work.promptId,state:"completed",envelope:null,result:null})]);
}));

test("daily or scheduled Weaver cannot widen role capabilities; completion checks remain canonical", () => fixture(f => {
  f.seed("root");
  const daily = f.admitLegacy();
  const id = daily.kind === "admitted" ? daily.runIds[0] : undefined;
  if (!id) throw new Error("No daily review");
  const work = f.startBroker(id);
  expect(f.actions.tools(f.run(id))).not.toContain("thoughtloom_interpretation");
  expect(work.call("thoughtloom_interpretation",{text:"Forbidden",sourceIds:[]}).result).toBeNull();
  expect(JSON.parse(work.call("thoughtloom_complete_weave",{reply:"Both checks supposedly done"}).result ?? "null")).toMatchObject({ok:false});
  const title = work.call("thoughtloom_title_fill",{title:"Daily generated title"});
  expect(JSON.parse(title.result ?? "null")).toMatchObject({status:"filled"});
  expect(title.replay()).toBe(title.result);
  expect(title.replay({title:"Different title proposal"})).toBeNull();
  expect(f.db.query("SELECT count(*) AS n FROM run_operation_receipts WHERE run_id=?").get(id)).toEqual({n:1});
  // Even complete run/step rows alone cannot stamp a native review lacking an accepted stage.
  expect(() => immediate(f.db,() => {
    f.db.run("UPDATE run_steps SET state='completed',native_state='completed' WHERE run_id=?",[id]);
    f.db.run("UPDATE runs SET status='completed' WHERE id=?",[id]);
    f.db.run("UPDATE daily_review_items SET completed_at=? WHERE run_id=?",[f.clock.now,id]);
  })).toThrow("review completion immutable or unconfirmed");
  expect(JSON.parse(work.call("thoughtloom_complete_weave",{titleCheck:"complete",connectionCheck:"complete"}).result ?? "null"))
    .toMatchObject({status:"staged"});
  expect(work.settle(work.occurrences.slice(0,-1))).toBe("uncertain");
  expect(f.reviews.lastReviewedAt("root")).toBeNull();
  expect(work.settle()).toBe("completed");
  expect(f.reviews.lastReviewedAt("root")).toBe(f.clock.now);
  expect(f.runs.reply(id)).toBeNull();
  expect(f.steps.steps(id)).toEqual([expect.objectContaining({promptId:work.promptId,state:"completed",envelope:null,result:null})]);

  const {contribution} = f.classic.admit("user","evolve",{parentId:"root",text:"Connection discovery for this idea."});
  const discovery = f.db.query<{id:string},[string]>("SELECT id FROM runs WHERE weave_subject_id=?").get(contribution?.id ?? "");
  if (!discovery) throw new Error("No connection discovery run");
  expect(f.actions.tools(f.run(discovery.id))).not.toContain("thoughtloom_title_fill");
}));

test("connection review publishes only its owned internal completion stamp", () => fixture(f => {
  f.seed("root");
  const batch = f.admit();
  const id = batch.kind === "admitted" ? batch.runIds[0] : undefined;
  if (!id) throw new Error("No connection review");
  const work = f.startBroker(id);
  expect(work.call("thoughtloom_title_fill",{title:"Not a title job"}).result).toBeNull();
  expect(JSON.parse(work.call("thoughtloom_complete_weave",{titleCheck:"complete",connectionCheck:"complete"}).result ?? "null")).toMatchObject({ok:false});
  expect(JSON.parse(work.call("thoughtloom_complete_weave",{reply:"No warranted connections."}).result ?? "null"))
    .toMatchObject({status:"staged"});
  expect(work.settle()).toBe("completed");
  expect(f.reviews.lastReviewedAt("root")).toBe(f.clock.now);
  expect(f.runs.reply(id)).toBeNull();
  expect(f.store.getThought("root")?.title).toBeNull();
}));

test("Classic Evolve uses canonical contribution, associations and missing-title outcome", () => fixture(f => {
  f.seed("root");
  const {run,contribution} = f.classic.admit("user","evolve",{parentId:"root",text:"Start a conversation."});
  if (!contribution) throw new Error("No contribution");
  const work = f.start(run.id);
  expect(() => work.invoke("thoughtloom_development",{parentId:"root",text:"Wrong parent",sourceIds:[]}).apply()).toThrow(NativeWorkflowRefusal);
  const result = work.invoke("thoughtloom_development",{parentId:contribution.id,text:"A related development",sourceIds:[]}).apply();
  const final = stage(work.invoke("thoughtloom_complete_evolve",{reply:"A user-facing completion."}));
  expect(work.settle(final)).toBe("failed");
  expect(f.runs.reply(run.id)).toMatchObject({state:"interrupted",thoughtIds:[result.evidence?.thoughtId]});
  expect(f.steps.cancellation(run.id)).toBe("settled");
  expect(f.db.query(`SELECT weave_trigger_id AS trigger FROM runs WHERE weave_subject_id=?`).get(String(result.evidence?.thoughtId)))
    .toEqual({trigger:`connection-discovery:${run.id}`});
}));

test("retained media is exposed only as a scoped daemon path intent; failed interpretation keeps the limitation", () => fixture(f => {
  const thoughtId = "media-root", sourceId = "source-from-daemon";
  f.store.initializeMediaStore("test-owned-media-store");
  f.store.saveMediaSource({requestKey:"owned-original",sha256:new Uint8Array(32),thought:{
    id:thoughtId,text:null,title:null,titleAuthor:null,kind:"media-original",author:"source",origin:"media-import",
    parentId:null,sourceIds:[],createdAt:f.clock.now,mediaSource:{
      id:sourceId,name:"Fixture original.pdf",mimeType:"application/pdf",byteLength:123,
      fileAuthorship:"unverified",clarification:null,clarificationAuthor:null,
    },
  }});
  const titleOnly = f.ops.admitWeave("user",{subjectId:thoughtId,triggerId:"title-clear:owned-invitation"});
  expect(f.actions.tools(titleOnly)).toEqual(["thoughtloom_title_fill","thoughtloom_complete_weave"]);
  const titleWork = f.start(titleOnly.id);
  expect(() => titleWork.invoke("thoughtloom_read_thought",{id:thoughtId}).apply()).toThrow(NativeWorkflowRefusal);
  titleWork.invoke("thoughtloom_title_fill",{title:"A descriptor-derived title"}).apply();
  expect(titleWork.settle(stage(titleWork.invoke("thoughtloom_complete_weave",{reply:"Title filled."})))).toBe("completed");

  const run = f.ops.admitWeave("user",{subjectId:thoughtId,triggerId:"owned-media-interpretation"});
  const work = f.start(run.id);
  expect(() => work.invoke("thoughtloom_read_thought",{id:thoughtId,path:"/model/chosen"}).apply()).toThrow(NativeWorkflowRefusal);
  expect(work.invoke("thoughtloom_read_thought",{id:thoughtId}).apply()).toMatchObject({mediaOriginal:{thoughtId,sourceId}});
  const final = stage(work.invoke("thoughtloom_complete_weave",{reply:"I could not open the original."}));
  expect(work.settle(final)).toBe("failed");
  expect(f.runs.reply(run.id)).toMatchObject({role:"fallback",thoughtIds:[thoughtId],text:"I could not open the original."});
}));

test("native Ideas preparation seals no full-read witnesses and keeps the bounded context snapshot", () => fixture(f => {
  const text = "x".repeat(4096);
  f.store.saveThought({id:"long-focus",text:`${text} private remainder`,title:null,titleAuthor:null,
    author:"user",kind:"captured-original",origin:"fixture",createdAt:f.clock.now,parentId:null,sourceIds:[]});
  const session = f.ideas.create("long-focus");
  const admitted = f.ideas.admit(session.id,"native-preparation",{parentId:"long-focus",text:"Discuss this idea."});
  if (!admitted.run) throw new Error("No ideas run");
  const id = admitted.run.id;
  const work = f.startBroker(id);
  expect(readNativeWorkflowPolicy(f.db,id)).toMatchObject({initialThoughtIds:[],protected:true});
  expect(f.db.query("SELECT kind,ref_id,full_read FROM run_context WHERE run_id=?").all(id))
    .toEqual([{kind:"thought",ref_id:"long-focus",full_read:0}]);
  const input = f.steps.steps(id)[0]?.input;
  expect(JSON.parse(input ?? "null")).toMatchObject({kind:"ideas-job",context:{
    turnId:admitted.turn.id,parentId:"long-focus",text:"Discuss this idea.",history:[],
    focus:[{id:"long-focus",text}],
  }});
  expect(input).not.toContain("private remainder");
  expect(JSON.parse(work.call("thoughtloom_submit_ideas_reply",{reply:"Start with its main claim.",selections:[]}).result ?? "null"))
    .toMatchObject({status:"staged"});
  expect(work.settle()).toBe("completed");
}));

test("failed native Ideas witness sealing leaves the prompt unprepared", () => fixture(f => {
  f.seed("anchor");
  const session = f.ideas.create("anchor");
  const admitted = f.ideas.admit(session.id,"native-seal-failure",{parentId:"anchor",text:"Discuss this idea."});
  if (!admitted.run) throw new Error("No ideas run");
  const id = admitted.run.id;
  immediate(f.db,() => admitNativeWorkflowTools(f.db,id,f.actions.tools(f.run(id)),false));
  const claim = f.runs.claim(id);
  const contextRefs = () => f.db.query("SELECT kind,ref_id,full_read FROM run_context WHERE run_id=?").all(id);
  const before = contextRefs();
  f.db.exec(`CREATE TRIGGER fixture_fail_ideas_seal BEFORE UPDATE OF initial_thought_ids_json ON native_workflow_tool_runs
    BEGIN SELECT RAISE(ABORT,'owned witness seal fault'); END;`);
  const execution = new SqliteEvolveExecution(f.db,f.sources);
  expect(() => execution.prepare(claim,context => protocolJson({kind:"ideas-job",context}))).toThrow("owned witness seal fault");
  expect(f.steps.steps(id)[0]?.input).toBeNull();
  expect(readNativeWorkflowPolicy(f.db,id)?.initialThoughtIds).toBeNull();
  expect(contextRefs()).toEqual(before);
}));

test("Ideas-only stages exact attributed reply passages but commits early saves without making dialogue knowledge", () => fixture(f => {
  f.seed("root");
  const session = f.ideas.create("root");
  const text = "A shared log makes follow-up easier.";
  const admitted = f.ideas.admit(session.id,"test-turn",{parentId:"root",text});
  if (!admitted.run) throw new Error("No ideas run");
  const run = f.run(admitted.run.id), work = f.start(run.id,true);
  expect(f.actions.tools(run)).toEqual(["thoughtloom_save_idea","thoughtloom_submit_ideas_reply"]);
  expect(() => work.invoke("thoughtloom_read_thought",{id:"root"}).apply()).toThrow(NativeWorkflowRefusal);
  expect(() => work.invoke("thoughtloom_save_idea",{speaker:"ai",text:"Unfinished reply.",parentId:"root"}).apply()).toThrow(NativeWorkflowRefusal);
  const early = work.invoke("thoughtloom_save_idea",{speaker:"user",text,parentId:"root"});
  const earlyEffect = early.apply();
  const human = earlyEffect.evidence?.thoughtId;
  if (typeof human !== "string") throw new Error("Expected automatic save receipt");
  const child = {speaker:"ai",source:"synthesis",text:"A log can clarify who follows up.",parentId:human};
  expect(() => work.invoke("thoughtloom_save_idea",child).apply()).toThrow(NativeWorkflowRefusal);
  expect(work.invoke("thoughtloom_save_idea",child,[early.accepted(earlyEffect)]).apply().evidence).toHaveProperty("thoughtId");
  const reply = "Compare both approaches. A shared board makes ownership visible.";
  expect(() => work.invoke("thoughtloom_submit_ideas_reply",{reply,selections:[{speaker:"ai",text:"Not from reply."}]}).apply())
    .toThrow(NativeWorkflowRefusal);
  const final = stage(work.invoke("thoughtloom_submit_ideas_reply",{reply,selections:[{speaker:"ai",text:"A shared board makes ownership visible."}]}));
  expect(f.ideas.read(session.id).turns[0]).toMatchObject({reply:null,saves:[{thoughtId:human},{parentId:human}]});
  expect(work.settle(final)).toBe("completed");
  expect(f.runs.reply(run.id)).toBeNull();
  expect(f.ideas.read(session.id).turns[0]).toMatchObject({reply,saves:[
    {thoughtId:human,text,speaker:"user",selectedBy:"ai",parentId:"root"},
    {speaker:"ai",parentId:human},
    {speaker:"ai",text:"A shared board makes ownership visible.",parentId:"root"},
  ]});
  const indices = f.db.query<{index:number},[]>("SELECT selection_index AS 'index' FROM evolve_saves ORDER BY position").all().map(value => value.index);
  expect(indices[0]).toBeGreaterThanOrEqual(16);
  expect(indices[1]).toBeGreaterThan(16);
  expect(indices[2]).toBe(0);
  expect(f.steps.steps(run.id)).toHaveLength(1);
}));

test("Stop and native failure cannot publish a previously staged reply", () => fixture(f => {
  f.seed("root");
  const run = f.ops.admitWeave("user",{subjectId:"root",triggerId:"test-failure"});
  const work = f.start(run.id);
  const final = stage(work.invoke("thoughtloom_complete_weave",{reply:"Must never be published."}));
  expect(work.settle(final,false)).toBe("failed");
  expect(f.runs.reply(run.id)).toBeNull();
  const stopRun = f.ops.admitWeave("user",{subjectId:"root",triggerId:"test-stop"});
  const stopped = f.start(stopRun.id);
  const staged = stage(stopped.invoke("thoughtloom_complete_weave",{reply:"Also not publishable."}));
  f.runs.stop(stopRun.id);
  expect(() => stopped.settle(staged)).toThrow(RunFenceError);
  expect(f.runs.reply(stopRun.id)).toBeNull();
}));

test("receipt upgrade retains old rows, trigger guards, indexes, and issued membership with foreign keys enabled", () => {
  using db = new Database(":memory:");
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE runs(id TEXT PRIMARY KEY,kind TEXT,weave_subject_id TEXT,input_thought_id TEXT);
    CREATE TABLE thoughts(id TEXT PRIMARY KEY);
    CREATE TABLE run_steps(run_id TEXT,prompt_id TEXT);
    CREATE TABLE run_operation_receipts(run_id TEXT NOT NULL REFERENCES runs(id),operation_id TEXT NOT NULL,operation_json TEXT NOT NULL,
      thought_id TEXT REFERENCES thoughts(id),result_json TEXT NOT NULL,format TEXT NOT NULL DEFAULT 'legacy' CHECK(format IN ('legacy','step')),
      PRIMARY KEY(run_id,operation_id), UNIQUE(run_id,operation_id,thought_id));
    CREATE TABLE run_issued_thoughts(run_id TEXT NOT NULL REFERENCES runs(id),operation_id TEXT NOT NULL,thought_id TEXT NOT NULL REFERENCES thoughts(id),
      position INTEGER NOT NULL,PRIMARY KEY(run_id,position),FOREIGN KEY(run_id,operation_id,thought_id) REFERENCES run_operation_receipts(run_id,operation_id,thought_id));
    CREATE INDEX owned_issued_index ON run_issued_thoughts(thought_id);
    CREATE TRIGGER owned_receipt_guard BEFORE INSERT ON run_operation_receipts WHEN NEW.run_id='restricted'
      BEGIN SELECT RAISE(ABORT,'owned authority'); END;
    INSERT INTO runs VALUES ('woven','weave','subject',NULL),('restricted','search',NULL,NULL);
    INSERT INTO thoughts VALUES ('subject'),('child');
    INSERT INTO run_steps VALUES ('woven','msg_owned');
    INSERT INTO run_steps VALUES ('restricted','attempt');
    INSERT INTO run_operation_receipts(rowid,run_id,operation_id,operation_json,thought_id,result_json,format)
      VALUES (7,'woven','msg_owned','{}','child','{}','step');
    INSERT INTO run_issued_thoughts(rowid,run_id,operation_id,thought_id,position) VALUES (11,'woven','msg_owned','child',0);`);
  immediate(db,() => migrateRunReceipts(db));
  expect(db.query("SELECT rowid,operation_id,format FROM run_operation_receipts").all()).toEqual([{rowid:7,operation_id:"msg_owned",format:"step"}]);
  expect(db.query("SELECT rowid,operation_id,position FROM run_issued_thoughts").all()).toEqual([{rowid:11,operation_id:"msg_owned",position:0}]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='owned_issued_index'").get()).not.toBeNull();
  expect(() => db.run(`INSERT INTO run_operation_receipts VALUES ('restricted','attempt','{}',NULL,'{}','step')`)).toThrow("owned authority");
  expect(() => db.run(`INSERT INTO run_operation_receipts VALUES ('woven','not-a-prompt','{}',NULL,'{}','step')`)).toThrow("persisted prompt");
  db.run(`INSERT INTO run_operation_receipts VALUES ('woven','native:fixture','{}',NULL,'{}','native')`);
});
