import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { RunWorker, ConnectionScreeningPort } from "../src/agent/worker";
import { workflowHistory } from "../src/agent/export-tool-history";
import { RunAdmissionService, RunFenceError, RunForbiddenError } from "../src/domain/run";
import { protocolJson } from "../src/domain/run-protocol";
import { screeningPolicy } from "../src/domain/connection-screening";
import { SqliteDailyReviews } from "../src/storage/daily-review";
import { SqliteStore } from "../src/storage/sqlite";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { SqliteReinterpretations } from "../src/storage/reinterpretation";
import { readAgentBinding } from "../src/storage/run-record";
import { createLogger, type LogRecord } from "../src/logging";
import type { EvolveNativeClient, NativeWorkflowTestScript } from "./fixtures/evolve-native-client";
import { nativeCompletion, nativeTool, nativeWorkflowWorker } from "./fixtures/native-workflow-worker";
import { dailyReviewFixture, reviewComplete, reviewPolicy, type DailyReviewFixture } from "./fixtures/daily-review";

function admit(f: DailyReviewFixture): string {
  const batch = f.admitLegacy(); if (batch.kind !== "admitted" || !batch.runIds[0]) throw new Error("Expected owned review");
  return batch.runIds[0];
}
const completeReview: NativeWorkflowTestScript = async turn => {
  const {titleCheck,connectionCheck} = reviewComplete;
  await nativeCompletion(turn,"thoughtloom_complete_weave",{titleCheck,connectionCheck});
};
function worker(f: DailyReviewFixture, script = completeReview, screening?: ConnectionScreeningPort, db = f.db, client?: EvolveNativeClient) {
  return nativeWorkflowWorker(db,f.sources,f.dir,script,{screening,client});
}
async function execute(f: DailyReviewFixture, id: string, script: NativeWorkflowTestScript) {
  const {instance,client} = worker(f,script);
  try {
    await until(instance,id,() => ["completed","failed","interrupted"].includes(f.run(id).status));
    expect(client.scriptErrors).toEqual([]);
    expect(client.prompts).toHaveLength(1);
    return client;
  } finally { instance.pause(); await instance.drain(); }
}
async function until(w: RunWorker, id: string, predicate: () => boolean) {
  for (let i=0;i<64 && !predicate();i++) await w.tick(id);
  expect(predicate()).toBe(true);
}

test("successful no-change review persists across reopen without public output or immutable mutations", async () => dailyReviewFixture(async f => {
  f.seed("subject"); const before = f.store.getThought("subject"), id = admit(f);
  expect(f.reviews.lastReviewedAt("subject")).toBeNull();
  f.clock.now = "2031-01-02T00:00:01.000Z";
  await execute(f,id,async turn => {
    expect(await nativeTool(turn,"thoughtloom_complete_weave",{reply:"not both checks"})).toMatchObject({ok:false});
    await completeReview(turn);
  });
  expect(f.run(id).status).toBe("completed"); expect(f.store.getThought("subject")).toEqual(before);
  expect(f.runs.reply(id)).toBeNull(); expect(f.db.query("SELECT * FROM responses").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM run_issued_thoughts").all()).toEqual([]);
  expect(f.db.query("SELECT review_date,completed_at FROM daily_review_items").get()).toEqual({review_date:"2031-01-01",completed_at:f.clock.now});
  const reader = new Database(f.path);
  try { expect(new SqliteDailyReviews(reader,f.sources,reviewPolicy).lastReviewedAt("subject")).toBe(f.clock.now); }
  finally { reader.close(); }
}));
test("completion stamp and run completion roll back together", async () => dailyReviewFixture(async f => {
  f.seed("subject"); const id = admit(f), {instance,client} = worker(f);
  try {
    await until(instance,id,() => client.prompts.length === 1);
    expect(client.scriptErrors).toEqual([]);
    const run = f.run(id), step = f.steps.steps(id)[0], binding = readAgentBinding(f.db,id);
    if (!binding || !step?.input) throw new Error("Expected entered review prompt and matching binding");
    const history = workflowHistory(binding,{promptId:step.promptId,input:step.input},client.messages.get(run.sessionId) ?? [],[],{});
    if (history.state !== "terminal") throw new Error("Expected positive fixture terminal evidence");
    const settle = () => instance.workflowToolBroker.settle({runId:id,generation:run.generation},run.sessionId,binding.serviceUrl,step.promptId,history);
    f.db.exec(`CREATE TRIGGER owned_completion_fault BEFORE UPDATE ON daily_review_items BEGIN SELECT RAISE(ABORT,'owned stamp fault'); END;`);
    expect(settle).toThrow("owned stamp fault");
    expect(f.run(id).status).toBe(run.status); expect(f.reviews.lastReviewedAt("subject")).toBeNull();
    f.db.exec("DROP TRIGGER owned_completion_fault"); expect(settle()).toBe("completed");
    expect(f.run(id).status).toBe("completed"); expect(f.reviews.lastReviewedAt("subject")).toBe(f.clock.now);
  } finally { instance.pause(); await instance.drain(); }
}));
test("a concurrent user title wins, and the one native prompt retains the two-check contract", async () => dailyReviewFixture(async f => {
  f.seed("subject"); const id = admit(f), original = f.store.getThought("subject");
  if (!original) throw new Error("Expected owned subject");
  await execute(f,id,async turn => {
    expect(turn.input.text).toContain("titleCheck"); expect(turn.input.text).toContain("connectionCheck");
    f.titles.setUser("user","subject","My current title");
    expect(await nativeTool(turn,"thoughtloom_title_fill",{title:"Late AI label"})).toEqual({type:"title-fill",status:"unchanged"});
    await completeReview(turn);
  });
  expect(f.steps.steps(id)).toEqual([expect.objectContaining({state:"completed",envelope:null,result:null})]);
  expect(f.store.getThought("subject")).toEqual({...original,title:"My current title",titleAuthor:"user"});
}));
test("saved title/connection effects survive later failure without recording review success", async () => dailyReviewFixture(async f => {
  f.seed("a"); f.seed("b"); const id = admit(f);
  await execute(f,id,async turn => {
    expect(await nativeTool(turn,"thoughtloom_title_fill",{title:"Owned generated label"})).toEqual({type:"title-fill",status:"filled"});
    await nativeTool(turn,"thoughtloom_read_thought",{id:"b"});
    const args = {fromId:"a",toId:"b",category:"supports",explanation:"Owned warranted relation",sourceIds:[]};
    expect(await nativeTool(turn,"thoughtloom_connection",args)).toMatchObject({type:"connection",status:"created"});
    expect(await nativeTool(turn,"thoughtloom_connection",args)).toMatchObject({type:"connection",status:"already-present"});
    return "failed";
  });
  expect(f.store.getThought("a")?.title).toBe("Owned generated label");
  expect(f.db.query("SELECT id FROM connections").all()).toHaveLength(1);
  expect(f.reviews.lastReviewedAt("a")).toBeNull(); expect(f.run(id).status).toBe("failed");
  expect(f.runs.reply(id)).toBeNull();
}));
test("daily writes cannot escape their fixed subject, publish thoughts or bypass through legacy operations", async () => dailyReviewFixture(async f => {
  for (const name of ["a","b","c"]) f.seed(name);
  const id = admit(f);
  await execute(f,id,async turn => {
    await nativeTool(turn,"thoughtloom_read_thought",{id:"b"});
    await nativeTool(turn,"thoughtloom_read_thought",{id:"c"});
    expect(await nativeTool(turn,"thoughtloom_connection",{fromId:"b",toId:"c",category:"related",
      explanation:"Owned but wrong subject",sourceIds:[]})).toMatchObject({ok:false,code:"operation_not_authorized"});
    expect((await turn.call("thoughtloom_interpretation",{text:"Forbidden",sourceIds:[]})).status).toBe(403);
    const claim = {runId:id,generation:f.run(id).generation};
    expect(() => f.runs.commit(claim,{id:"legacy",type:"development",parentId:"a",text:"Forbidden",sourceIds:[]})).toThrow(RunForbiddenError);
    expect(() => f.runs.recordPartial(claim,{id:"draft",text:"Forbidden reply",role:"fallback",thoughtIds:["a"]})).toThrow(RunForbiddenError);
    await completeReview(turn);
  });
  expect(f.db.query("SELECT * FROM connections").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM run_operation_receipts").all()).toEqual([]);
}));
test("a retained forbidden receipt/result cannot be replayed, advanced or completed", async () => dailyReviewFixture(f => {
  f.seed("a"); const id = admit(f), claim = f.prepare(id), promptId = f.run(id).promptId;
  const operation = {type:"interpretation",text:"Forbidden interpretation",sourceIds:[]} as const;
  const req = {capability:"interpretation",arguments:{text:operation.text,sourceIds:[]}} as const;
  f.steps.completeStep(claim,promptId,{version:1,kind:"request",request:req});
  const thought = {...f.store.getThought("a"),id:"retained",text:operation.text,title:null,titleAuthor:null,author:"ai" as const,kind:"ai-interpretation" as const,origin:"weave",parentId:"a",sourceIds:[],createdAt:f.clock.now};
  f.store.saveThought(thought);
  const result = {type:"interpretation",thought};
  f.db.run("INSERT INTO run_operation_receipts(run_id,operation_id,operation_json,thought_id,result_json,format) VALUES (?,?,?,?,?,'step')",
    [id,promptId,protocolJson(operation),thought.id,protocolJson(result)]);
  f.db.run("UPDATE run_steps SET result_json=? WHERE run_id=? AND prompt_id=?",[protocolJson(result),id,promptId]);
  expect(() => f.ops.executeStep(claim,promptId,operation)).toThrow(RunForbiddenError);
  expect(() => f.capabilities.dispatch(claim,promptId,req)).toThrow(RunForbiddenError);
  expect(() => f.steps.advance(claim,promptId,result,{promptId:"forged-successor",input:"forged result"})).toThrow(RunForbiddenError);
  expect(() => f.state.finish(claim,promptId)).toThrow(RunForbiddenError);
  expect(f.reviews.lastReviewedAt("a")).toBeNull();
}));
test("daily screening is not suppressed by a historical creation owner", async () => dailyReviewFixture(f => {
  f.seed("root"); f.seed("z");
  new SqliteStore(f.db,f.sources).saveThought({id:"a",text:"Owned contribution",title:null,titleAuthor:null,author:"user",kind:"user-contribution",origin:"contribution",createdAt:"2029-01-01T00:00:00Z",parentId:"root",sourceIds:[]});
  const owner = f.db.query<{id:string},[]>("SELECT id FROM runs WHERE weave_subject_id='a'").get();
  if (!owner) throw new Error("Expected direct discovery owner");
  f.runs.stop(owner.id); f.state.settleUnsubmitted(owner.id);
  const id = admit(f), claim = f.runs.claim(id);
  expect(f.ops.weaveIntent(id)?.subjectId).toBe("a"); expect(f.state.ownsScreening(id)).toBe(true);
  expect(f.state.beginScreening(claim,"a",screeningPolicy("owned-daily-judge"))).toEqual(["root","z"]);
}));
test.each(["stop","reject-restore","restore"] as const)("held daily screening is fenced by %s", async reason => dailyReviewFixture(async f => {
  f.seed("a"); f.seed("z"); const id = admit(f), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const {client,instance:w} = worker(f,completeReview,{identity:"held-owned-judge",async judge() { entered.resolve(); await release.promise; return 0.9; }});
  const prepare = async () => { for (let i=0;i<6;i++) await w.tick(id); };
  const flight = prepare();
  try {
    await Promise.race([entered.promise,flight.then(() => { throw new Error("Expected held judge entry"); })]);
    if (reason === "stop") f.runs.stop(id);
    if (reason === "reject-restore") { f.rejection.rejectThought("user","z"); f.rejection.restoreThought("user","z"); }
    if (reason === "restore") f.db.run("INSERT INTO restore_fences VALUES ('run',?,?,?,'{}')",[id,"a".repeat(64),f.clock.now]);
    release.resolve(); await flight;
    expect(client.prompts).toEqual([]); expect(f.reviews.lastReviewedAt("a")).toBeNull();
    expect(f.steps.steps(id)[0]?.input).toBeNull();
  } finally { release.resolve(); await flight; w.pause(); await w.drain(); }
}));
test("prepared daily prompt and uncertain native identity survive restart without automatic resubmission", async () => dailyReviewFixture(async f => {
  f.seed("a"); const id = admit(f), {client,instance:first} = worker(f);
  client.dropNextAck = true;
  await until(first,id,() => client.prompts.length === 1); client.historyMode = "empty";
  const exact = f.steps.steps(id)[0]; expect(exact?.input).toContain("thoughtloom_complete_weave");
  expect(f.run(id).status).toBe("uncertain"); first.pause(); await first.drain();
  const reopened = new Database(f.path), {instance:second} = worker(f,completeReview,undefined,reopened,client);
  try {
    for (let i=0;i<8;i++) await second.tick(id);
    expect(client.prompts).toHaveLength(1); expect(f.steps.steps(id)[0]?.input).toBe(exact?.input);
    expect(f.reviews.lastReviewedAt("a")).toBeNull();
    client.historyMode = "normal";
    await until(second,id,() => f.run(id).status === "completed");
    expect(client.prompts).toHaveLength(1); expect(f.steps.steps(id)[0]?.promptId).toBe(exact?.promptId);
    expect(f.reviews.lastReviewedAt("a")).toBe(f.clock.now);
  } finally { second.pause(); await second.drain(); reopened.close(); }
}));
test("daily review is outside interpretation retirement authority", async () => dailyReviewFixture(f => {
  f.seed("a"); const id = admit(f); f.runs.stop(id);
  const reinterpret = new SqliteReinterpretations(f.db,f.sources);
  expect(() => reinterpret.prepareRetirement("a",id)).toThrow();
  expect(new SqliteRunWorkerState(f.db,f.sources).settleUnsubmitted(id)).toBe(true);
}));
test("daily screening exhausts eligible pairs and hands only nominations to authoritative Weaver", async () => dailyReviewFixture(async f => {
  f.seed("a"); for (let i=0;i<7;i++) f.seed(`z-${i}`); f.seed("rejected"); f.rejection.rejectThought("user","rejected");
  const id = admit(f), judged: string[] = [];
  const {client,instance:w} = worker(f,completeReview,{identity:"owned-exhaustive-daily",async judge(pair) {
    expect(f.db.inTransaction).toBe(false); judged.push(pair.thoughtB.id); return pair.thoughtB.id === "z-0" ? 0.60 : 0.1;
  }});
  try {
    await until(w,id,() => f.run(id).status === "completed");
    expect(judged.toSorted()).toEqual(Array.from({length:7},(_,i) => `z-${i}`));
    const prompt = JSON.parse(client.prompts[0]?.text ?? "null") as {nominations:{id:string}[];instructions:string[]};
    expect(prompt.nominations.map(thought => thought.id)).toEqual(["z-0"]);
    expect(JSON.stringify(prompt.nominations)).not.toMatch(/score|probability|noul/i);
    expect(prompt.instructions.join(" ")).toMatch(/continue searching beyond/i);
    expect(f.reviews.lastReviewedAt("a")).toBe(f.clock.now);
  } finally { w.pause(); await w.drain(); }
}));
test("active edges with rejected provenance skip screening, but a later day's rejected edge is not a negative cache", async () => dailyReviewFixture(async f => {
  f.seed("a"); f.seed("z"); f.seed("PRIVATE-SOURCE-ID");
  f.store.saveConnection({id:"owned-visible-edge",fromId:"z",toId:"a",category:"supports",proposedBy:"user",explanation:"Owned active relation",sourceIds:["PRIVATE-SOURCE-ID"]});
  f.rejection.rejectThought("user","PRIVATE-SOURCE-ID");
  const firstBatch = f.admitLegacy(); if (firstBatch.kind !== "admitted") throw new Error("Expected owned first batch");
  const firstId = firstBatch.runIds.find(id => f.ops.weaveIntent(id)?.subjectId === "a");
  if (!firstId) throw new Error("Expected owned a review");
  const firstCalls:string[] = [];
  const {client:firstClient,instance:first} = worker(f,completeReview,{identity:"owned-provenance-exclusion",async judge(pair) { firstCalls.push(pair.thoughtB.id); return 0.9; }});
  try {
    await until(first,firstId,() => f.run(firstId).status === "completed");
    expect(firstCalls).toEqual([]);
    const input = firstClient.prompts[0]?.text ?? "";
    expect(input).toContain("owned-visible-edge"); expect(input).not.toContain("PRIVATE-SOURCE-ID");
    expect((JSON.parse(input) as {nominations:unknown[]}).nominations).toEqual([]);
    expect(f.db.query("SELECT excluded_connection_id FROM run_screening_pairs WHERE run_id=?").get(firstId)).toEqual({excluded_connection_id:"owned-visible-edge"});
  } finally { first.pause(); await first.drain(); }
  for (const id of firstBatch.runIds.filter(id => id !== firstId)) { f.runs.stop(id); f.state.settleUnsubmitted(id); }
  f.rejection.rejectConnection("user","owned-visible-edge");
  const nextBatch = f.admitLegacy("2031-01-02T12:00:00.000Z"); if (nextBatch.kind !== "admitted") throw new Error("Expected owned next batch");
  const nextId = nextBatch.runIds.find(id => f.ops.weaveIntent(id)?.subjectId === "a");
  if (!nextId) throw new Error("Expected a fresh a review");
  const nextCalls:string[] = [];
  const {client:nextClient,instance:next} = worker(f,completeReview,{identity:"owned-provenance-exclusion",async judge(pair) { nextCalls.push(pair.thoughtB.id); return 0.9; }});
  try {
    await until(next,nextId,() => f.run(nextId).status === "completed");
    expect(nextCalls).toEqual(["z"]);
    const input = nextClient.prompts[0]?.text ?? "";
    expect((JSON.parse(input) as {nominations:{id:string}[]}).nominations.map(thought => thought.id)).toEqual(["z"]);
    expect(input).not.toContain("owned-visible-edge"); expect(input).not.toContain("PRIVATE-SOURCE-ID");
    expect(f.db.query("SELECT excluded_connection_id FROM run_screening_pairs WHERE run_id=?").get(firstId)).toEqual({excluded_connection_id:"owned-visible-edge"});
    expect(f.db.query("SELECT excluded_connection_id FROM run_screening_pairs WHERE run_id=?").get(nextId)).toEqual({excluded_connection_id:null});
  } finally { next.pause(); await next.drain(); }
},{rotationDays:1,maxPerDay:10}));
test("failed local daily screening logs sanitized Error and can complete through search-driven fallback", async () => dailyReviewFixture(async f => {
  f.seed("a"); f.seed("z"); const id = admit(f), records: LogRecord[] = [];
  const {instance:w,client} = nativeWorkflowWorker(f.db,{...f.sources,logger:createLogger("verbose",record => records.push(record))},f.dir,
    async turn => {
      await nativeTool(turn,"thoughtloom_search",{query:"Owned thinking"});
      await completeReview(turn);
    },{screening:{identity:"owned-failing-judge",async judge() { throw new Error("private-judge-exception"); }}});
  try {
    await until(w,id,() => f.run(id).status === "completed");
    expect(records.some(record => record.level === "error")).toBe(true);
    expect(JSON.stringify(records)).not.toContain("private-judge-exception");
    const prompt = JSON.parse(client.prompts[0]?.text ?? "null") as {nominations?:unknown;instructions:string[]};
    expect(prompt.nominations).toBeUndefined(); expect(prompt.instructions.join(" ")).toContain("Actively search existing thinking");
    expect(f.reviews.lastReviewedAt("a")).toBe(f.clock.now);
  } finally { w.pause(); await w.drain(); }
}));
test("daily connection no-op suppresses a rejected equivalent without exposing or cloning it", async () => dailyReviewFixture(async f => {
  f.seed("a"); f.seed("b");
  f.store.saveConnection({id:"hidden",fromId:"a",toId:"b",category:"related",proposedBy:"user",explanation:"REJECTED RELATION SENTINEL",sourceIds:[]});
  f.rejection.rejectConnection("user","hidden");
  const id = admit(f);
  await execute(f,id,async turn => {
    expect(turn.input.text).not.toContain("REJECTED RELATION SENTINEL");
    await nativeTool(turn,"thoughtloom_read_thought",{id:"b"});
    expect(await nativeTool(turn,"thoughtloom_connection",{fromId:"a",toId:"b",category:"related",explanation:"Owned proposal",sourceIds:[]}))
      .toEqual({type:"connection",status:"not-created"});
    await completeReview(turn);
  });
  expect(f.db.query("SELECT id FROM connections").all()).toEqual([{id:"hidden"}]);
  expect(f.reviews.lastReviewedAt("a")).toBe(f.clock.now);
}));
test("a forged prepared successor cannot carry forbidden historical authority into native submission", async () => dailyReviewFixture(async f => {
  f.seed("a"); const id = admit(f), claim = f.prepare(id), current = f.run(id);
  f.steps.completeStep(claim,current.promptId,{version:1,kind:"request",request:{capability:"interpretation",arguments:{text:"Forbidden",sourceIds:[]}}});
  f.db.run("UPDATE run_steps SET state='processed',result_json='{}' WHERE run_id=? AND prompt_id=?",[id,current.promptId]);
  f.db.run("INSERT INTO run_steps(run_id,position,prompt_id,input,state,native_state) VALUES (?,1,'forged-next','forged cached result','prepared','unknown')",[id]);
  f.db.run("UPDATE runs SET status='queued' WHERE id=?",[id]);
  const {client,instance:w} = worker(f);
  try {
    expect(() => f.runs.claim(id)).toThrow(RunForbiddenError);
    await w.tick(id);
    expect(client.prompts).toEqual([]); expect(f.reviews.lastReviewedAt("a")).toBeNull();
  }
  finally { w.pause(); await w.drain(); }
}));
test("positive creator Evolve cancellation evidence releases daily admission without reviving or cascading into the independent review", async () => dailyReviewFixture(async f => {
  f.seed("root");
  const origin = new RunAdmissionService({...f.sources,repository:f.runs}).admit("user","evolve",{parentId:"root",text:"Owned contribution"});
  if (!origin.contribution) throw new Error("Expected contribution");
  const subjectId = origin.contribution.id;
  const {client,instance:w} = worker(f,turn => nativeCompletion(turn,"thoughtloom_complete_evolve",{reply:"Owned Evolve reply"}));
  try {
    await until(w,origin.run.id,() => client.prompts.length === 1);
    f.runs.stop(origin.run.id);
    const owner = f.db.query<{id:string},[string]>("SELECT id FROM runs WHERE weave_subject_id=? AND weave_trigger_id LIKE 'connection-discovery:%'").get(subjectId);
    if (!owner) throw new Error("Expected creation owner");
    expect(f.state.settleUnsubmitted(owner.id)).toBe(true);
    f.rejection.rejectThought("user","root");
    expect(f.admit().kind).toBe("deferred");
    await until(w,origin.run.id,() => f.db.query<{state:string},[string]>("SELECT cancellation_state AS state FROM runs WHERE id=?").get(origin.run.id)?.state === "settled");
    expect(f.steps.steps(origin.run.id)[0]).toMatchObject({state:"completed",envelope:null});
    const id = admit(f); expect(f.ops.weaveIntent(id)?.subjectId).toBe(subjectId);
    f.runs.stop(origin.run.id); expect(f.run(id).status).toBe("queued");
    expect(f.run(origin.run.id).status).toBe("interrupted");
  } finally { w.pause(); await w.drain(); }
}));
