import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ScreeningPair } from "../src/agent/worker";
import { RunService } from "../src/domain/run";
import { bounded } from "./fixtures/media-files";
import { mediaPathFixture, type MediaPathFixture } from "./fixtures/media-path-worker";
import { connectionDiscoveryIntent, resolveWeavePurpose } from "../src/domain/weave-scheduling";
import { RunFenceError } from "../src/domain/run";
import { SqliteReinterpretations } from "../src/storage/reinterpretation";
import { SqliteRunRepository } from "../src/storage/run";
import { nativeCompletion, nativeTool, nativeWorkflowWorker, ownedWorkflowService } from "./fixtures/native-workflow-worker";
import type { NativeWorkflowTestScript } from "./fixtures/evolve-native-client";

type Owner = {id:string;status:string;triggerId:string};
function owners(db: Database, subjectId:string): Owner[] {
  return db.query<Owner,[string]>("SELECT id,status,weave_trigger_id AS triggerId FROM runs WHERE kind='weave' AND weave_subject_id=? ORDER BY rowid").all(subjectId);
}
function issued(db: Database, runId:string): string[] {
  return db.query<{id:string},[string]>("SELECT thought_id AS id FROM run_issued_thoughts WHERE run_id=? ORDER BY position").all(runId).map(row => row.id);
}
function oneOwner(db: Database, subjectId:string): Owner {
  const found = owners(db,subjectId);
  expect(found).toHaveLength(1);
  const owner = found[0];
  if (!owner) throw new Error("Expected the saved thought's discovery owner");
  expect(resolveWeavePurpose("ai-interpretation",owner.triggerId,null)).toBe("connection-only");
  return owner;
}
function nativeScreenedWorker(f: MediaPathFixture, script: NativeWorkflowTestScript) {
  const pairs: ScreeningPair[] = [];
  return {...nativeWorkflowWorker(f.db,f.sources,f.directory,script,{
    mediaPath:async sourceId => { if (sourceId !== f.source.mediaSource.id) throw new Error("Unexpected source"); return f.path; },
    screening:{identity:"owned-creation-judge",async judge(pair) { pairs.push(pair); return pair.thoughtB.id === f.subjectId ? 0.6 : 0.1; }},
  }),pairs};
}

test("each sibling interpretation has one connection-only owner and replay creates no recursive work or public reply", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.subjectId,triggerId:"sibling-discovery"});
  const w = f.nativeWorker(async turn => {
    await nativeTool(turn,"thoughtloom_title_fill",{title:"Owned source"});
    const args = {text:"First owned interpretation",sourceIds:[]};
    const first = await turn.call("thoughtloom_interpretation",args);
    expect(first.status).toBe(200);
    const replay = w.instance.workflowToolBroker.invoke({sessionId:turn.input.sessionID,promptId:turn.input.id,requestId:"request-2",
      messageId:`${turn.input.id}-tool-2`,toolCallId:"call-2",tool:"thoughtloom_interpretation",arguments:args},ownedWorkflowService,() => {});
    expect(replay).toBe(first.content);
    await nativeTool(turn,"thoughtloom_interpretation",{text:"Second owned interpretation",sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Parent weave complete"});
  });
  await f.until(w.instance,run.id,() => issued(f.db,run.id).length === 2);
  const ids = issued(f.db,run.id);
  expect(ids).toHaveLength(2);
  const discovery = ids.map(id => oneOwner(f.db,id));
  expect(new Set(discovery.map(item => item.id)).size).toBe(2);
  expect(ids.map(id => owners(f.db,id).map(owner => owner.id))).toEqual(discovery.map(owner => [owner.id]));
  await f.finish(w.instance,run.id);
  const originalThoughts = f.db.query("SELECT id FROM thoughts ORDER BY rowid").all();
  for (const owner of discovery) {
    let capabilities: readonly string[] = [];
    const child = f.nativeWorker(async turn => {
      capabilities = turn.tools;
      await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"No connection warranted"});
    });
    await f.finish(child.instance,owner.id);
    expect(f.run(owner.id).status).toBe("completed");
    const initial = child.client.prompts[0];
    if (!initial) throw new Error("Expected discovery prompt");
    expect(capabilities).toContain("thoughtloom_connection");
    expect(capabilities).toContain("thoughtloom_read_thought");
    expect(capabilities).not.toContain("thoughtloom_interpretation");
    expect(capabilities).not.toContain("thoughtloom_development");
    expect(capabilities).not.toContain("thoughtloom_title_fill");
    expect(f.runs.reply(owner.id)).toBeNull();
    expect(child.client.receipts.at(-1)?.tool).toBe("thoughtloom_complete_weave");
  }
  await w.instance.tick(run.id);
  expect(ids.map(id => owners(f.db,id).map(owner => owner.id))).toEqual(discovery.map(owner => [owner.id]));
  expect(f.db.query("SELECT id FROM thoughts ORDER BY rowid").all()).toEqual(originalThoughts);
},null));

test("generated thought, receipt, issued result and discovery owner roll back together on admission failure", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.subjectId,triggerId:"discovery-rollback"});
  f.titles.setUser("user",f.subjectId,"Owned subject");
  const before = f.db.query("SELECT id FROM thoughts ORDER BY rowid").all();
  f.db.exec(`CREATE TRIGGER owned_discovery_fault BEFORE INSERT ON runs
    WHEN NEW.weave_trigger_id LIKE 'connection-discovery:%' BEGIN SELECT RAISE(ABORT,'owned discovery admission fault'); END;`);
  const w = f.nativeWorker(async turn => {
    const failure = await turn.call("thoughtloom_interpretation",{text:"Owned atomic interpretation",sourceIds:[]});
    expect(failure.status).toBe(500);
    expect(f.db.query("SELECT id FROM thoughts ORDER BY rowid").all()).toEqual(before);
    expect(issued(f.db,run.id)).toEqual([]);
    expect(f.db.query("SELECT * FROM run_operation_receipts WHERE run_id=?").all(run.id)).toEqual([]);
    expect(f.db.query("SELECT * FROM native_workflow_tool_receipts WHERE run_id=?").all(run.id)).toEqual([]);
    f.db.exec("DROP TRIGGER owned_discovery_fault");
    await nativeTool(turn,"thoughtloom_interpretation",{text:"Owned atomic interpretation",sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Complete"});
  });
  try {
    await f.finish(w.instance,run.id);
    expect(f.run(run.id).status).toBe("completed");
    expect(w.client.scriptErrors).toEqual([]);
    const child = issued(f.db,run.id)[0];
    if (!child) throw new Error("Expected interpretation");
    oneOwner(f.db,child);
  } finally { f.db.exec("DROP TRIGGER IF EXISTS owned_discovery_fault"); }
},null));

test("Evolve contribution, original run and discovery owner roll back together on admission failure", async () => mediaPathFixture(async f => {
  const thoughts = f.db.query("SELECT id FROM thoughts ORDER BY rowid").all(), runs = f.db.query("SELECT id FROM runs ORDER BY rowid").all();
  f.db.exec(`CREATE TRIGGER owned_contribution_fault BEFORE INSERT ON runs
    WHEN NEW.weave_trigger_id LIKE 'connection-discovery:%' BEGIN SELECT RAISE(ABORT,'owned contribution discovery fault'); END;`);
  try {
    expect(() => f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned atomic contribution"})).toThrow("owned contribution discovery fault");
    expect(f.db.query("SELECT id FROM thoughts ORDER BY rowid").all()).toEqual(thoughts);
    expect(f.db.query("SELECT id FROM runs ORDER BY rowid").all()).toEqual(runs);
  } finally { f.db.exec("DROP TRIGGER owned_contribution_fault"); }
}));

test.each(["stopped","restored"] as const)("a %s legacy creator cannot admit fresh discovery for historical output", async reason => mediaPathFixture(async f => {
  const origin = f.ops.admitWeave("user",{subjectId:f.subjectId,triggerId:"owned-historical-creator"});
  const historical = {id:"owned-historical-output",text:"Owned historical development",title:null,author:"ai" as const,kind:"developing-idea" as const,createdAt:f.sources.now(),origin:"development",parentId:f.subjectId,sourceIds:[]};
  f.store.saveThought(historical);
  const operation = {id:"owned-historical-operation",type:"development",parentId:f.subjectId,text:historical.text,sourceIds:[]};
  f.db.run("INSERT INTO run_operation_receipts(run_id,operation_id,operation_json,thought_id,result_json) VALUES (?,?,?,?,?)",[origin.id,operation.id,JSON.stringify(operation),historical.id,JSON.stringify(historical)]);
  f.db.run("INSERT INTO run_issued_thoughts(run_id,operation_id,thought_id,position) VALUES (?,?,?,0)",[origin.id,operation.id,historical.id]);
  if (reason === "stopped") f.runs.stop(origin.id);
  else f.db.run("INSERT INTO restore_fences(entity_kind,entity_id,snapshot_sha256,restored_at,original_state_json) VALUES ('run',?,?,?,'{}')",[origin.id,"a".repeat(64),f.sources.now()]);
  expect(() => f.ops.admitWeave("user",connectionDiscoveryIntent(historical.id,origin.id))).toThrow(RunFenceError);
  expect(owners(f.db,historical.id)).toEqual([]);
}));

test("connection-only Weaver creates a warranted fixed-subject connection from nominated full reads with stable receipt replay", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned connection subject"});
  const contribution = admission.contribution; if (!contribution) throw new Error("Expected contribution");
  const owner = oneOwner(f.db,contribution.id);
  const args = {fromId:contribution.id,toId:f.subjectId,category:"extends",explanation:"Owned conceptual explanation",sourceIds:[f.subjectId]};
  let connectionId = "";
  const w = nativeScreenedWorker(f,async turn => {
    const result = await turn.call("thoughtloom_connection",args);
    expect(result.status).toBe(200);
    const decoded = JSON.parse(result.content ?? "null") as {type:string;status:string;connection:{id:string}};
    expect(decoded).toMatchObject({type:"connection",status:"created",connection:args});
    connectionId = decoded.connection.id;
    expect(w.instance.workflowToolBroker.invoke({sessionId:turn.input.sessionID,promptId:turn.input.id,requestId:"request-1",
      messageId:`${turn.input.id}-tool-1`,toolCallId:"call-1",tool:"thoughtloom_connection",arguments:args},ownedWorkflowService,() => {})).toBe(result.content);
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"One warranted connection"});
  });
  const responses = f.db.query("SELECT id FROM responses ORDER BY rowid").all();
  try {
    await f.until(w.instance,owner.id,() => f.db.query("SELECT 1 FROM connections").get() !== null);
    expect(f.store.getConnection(connectionId)).toMatchObject({...args,proposedBy:"ai"});
    expect(f.db.query("SELECT id FROM connections").all()).toEqual([{id:connectionId}]);
    expect(f.db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id=?").get(owner.id,f.subjectId)).toEqual({full_read:1});
    await f.finish(w.instance,owner.id);
    expect(f.run(owner.id).status).toBe("completed"); expect(f.runs.reply(owner.id)).toBeNull();
    expect(issued(f.db,owner.id)).toEqual([]);
    expect(f.db.query("SELECT id FROM responses ORDER BY rowid").all()).toEqual(responses);
  } finally { w.instance.pause(); await w.instance.drain(); }
}));

test.each(["interpretation","development","title-fill"] as const)("connection-only denies repeated %s tool calls without effects", async capability => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned authority contribution"});
  if (!admission.contribution) throw new Error("Expected contribution");
  const owner = oneOwner(f.db,admission.contribution.id);
  const args = capability === "title-fill" ? {title:"Forbidden title"} : capability === "development" ?
    {parentId:admission.contribution.id,text:"Forbidden development",sourceIds:[]} : {text:"Forbidden interpretation",sourceIds:[]};
  const before = f.db.query("SELECT id FROM thoughts ORDER BY rowid").all();
  const tool = `thoughtloom_${capability.replaceAll("-","_")}`;
  const w = f.nativeWorker(async turn => {
    expect(turn.tools).not.toContain(tool);
    expect((await turn.call(tool,args)).status).toBe(403);
    expect((await turn.call(tool,args)).status).toBe(403);
    expect(f.db.query("SELECT * FROM native_workflow_tool_receipts WHERE run_id=?").all(owner.id)).toEqual([]);
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"No changes"});
  });
  await f.finish(w.instance,owner.id);
  expect(f.run(owner.id).status).toBe("completed");
  expect(w.client.scriptErrors).toEqual([]);
  expect(f.db.query("SELECT id FROM thoughts ORDER BY rowid").all()).toEqual(before);
  expect(f.store.getThought(admission.contribution.id)?.title).toBeNull();
  expect(f.runs.reply(owner.id)).toBeNull();
}));

test("connection-only cannot connect unrelated endpoints or act as interpretation retirement/admission work", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned scoped contribution"});
  if (!admission.contribution) throw new Error("Expected contribution");
  const owner = oneOwner(f.db,admission.contribution.id), interpretations = new SqliteReinterpretations(f.db,f.sources);
  const subjectId = admission.contribution.id;
  expect(interpretations.byKey(admission.contribution.id,"new").eligibility.eligible).toBe(true);
  const explicit = interpretations.admit(subjectId,"parallel-interpretation").snapshot.run;
  if (!explicit) throw new Error("Expected independent interpretation");
  expect(f.runs.claim(explicit.id).runId).toBe(explicit.id);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const w = f.nativeWorker(async turn => {
    const result = await nativeTool(turn,"thoughtloom_connection",{fromId:f.subjectId,toId:f.source.id,category:"related",explanation:"Unrelated to fixed subject",sourceIds:[]});
    expect(result).toMatchObject({ok:false});
    entered.resolve(); await release.promise;
    return "interrupted";
  });
  let flight: Promise<void> = Promise.resolve();
  for (let i=0;i<12;i++) {
    flight = w.instance.tick(owner.id);
    if (await Promise.race([entered.promise.then(() => true),flight.then(() => false)])) break;
  }
  try {
    await bounded(entered.promise,"unrelated connection refusal");
    expect(f.db.query("SELECT id FROM connections").all()).toEqual([]);
    f.runs.stop(owner.id);
    expect(() => interpretations.prepareRetirement(subjectId,owner.id)).toThrow();
  } finally { release.resolve(); await bounded(flight,"unrelated connection cleanup"); }
  expect(w.client.scriptErrors).toEqual([]);
}));

test("all generated text creation owners screen exhaustively, including siblings and reinterpretation, without duplicate follow-up screening", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned screened contribution"});
  if (!admission.contribution) throw new Error("Expected contribution");
  f.titles.setUser("user",admission.contribution.id,"Screened contribution");
  const evolve = f.nativeWorker(async turn => {
    for (let index=0;index<2;index++) await nativeTool(turn,"thoughtloom_development",{parentId:admission.contribution?.id,text:`Owned generated development ${index}`,sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_evolve",{reply:"Owned discussion"});
  });
  await f.finish(evolve.instance,admission.run.id);
  const developments = issued(f.db,admission.run.id), latest = developments.at(-1);
  if (!latest) throw new Error("Expected developments");
  const ordinary = owners(f.db,latest).find(owner => resolveWeavePurpose("developing-idea",owner.triggerId,null) === "ordinary");
  if (!ordinary) throw new Error("Expected ordinary latest-development follow-up");
  f.titles.setUser("user",latest,"Latest development");
  f.titles.setUser("user",f.source.id,"Source label");
  const followup = nativeScreenedWorker(f,async turn => {
    for (let index=0;index<2;index++) await nativeTool(turn,"thoughtloom_interpretation",{text:`Owned sibling interpretation ${index}`,sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Owned follow-up"});
  });
  const reinterpretations = new SqliteReinterpretations(f.db,f.sources), reinterpretation = reinterpretations.admit(f.source.id,"new-owned-source").snapshot.run;
  if (!reinterpretation) throw new Error("Expected reinterpretation run");
  const media = nativeScreenedWorker(f,async turn => {
    await nativeTool(turn,"thoughtloom_interpretation",{text:"Owned fresh source interpretation",sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Owned source outcome"});
  });
  const workers = [followup,media];
  try {
    await f.finish(followup.instance,ordinary.id); await f.finish(media.instance,reinterpretation.id);
    expect(followup.pairs).toEqual([]); expect(media.pairs).toEqual([]);
    expect((JSON.parse(followup.client.prompts[0]?.text ?? "null") as {nominations?:unknown}).nominations).toBeUndefined();
    const generated = [admission.contribution.id,...developments,...issued(f.db,ordinary.id),...issued(f.db,reinterpretation.id)];
    expect(generated).toHaveLength(6);
    const textIds = f.db.query<{id:string},[]>("SELECT id FROM thoughts WHERE kind!='media-original' ORDER BY id").all().map(row => row.id);
    const before = {thoughts:f.db.query("SELECT id FROM thoughts ORDER BY rowid").all(),runs:f.db.query("SELECT id FROM runs ORDER BY rowid").all(),responses:f.db.query("SELECT id FROM responses ORDER BY rowid").all()};
    for (const subjectId of generated) {
      const discovery = owners(f.db,subjectId).filter(owner => resolveWeavePurpose("developing-idea",owner.triggerId,null) === "connection-only");
      expect(discovery).toHaveLength(1);
      const owner = discovery[0]; if (!owner) throw new Error("Expected creation owner");
      const w = nativeScreenedWorker(f,turn => nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"No useful connection"})); workers.push(w);
      await f.finish(w.instance,owner.id);
      expect(f.run(owner.id).status).toBe("completed");
      expect(w.pairs.map(pair => pair.thoughtB.id).sort()).toEqual(textIds.filter(id => id !== subjectId));
      expect(w.pairs.every(pair => pair.thoughtA.id === subjectId)).toBe(true);
      const prompt = JSON.parse(w.client.prompts[0]?.text ?? "null") as {nominations:{id:string}[];context:{job:{purpose:string}}};
      expect(prompt.context.job.purpose).toBe("connection-only");
      expect(prompt.nominations.map(thought => thought.id)).toEqual([f.subjectId]);
      expect(f.runs.reply(owner.id)).toBeNull();
    }
    expect(f.db.query("SELECT id FROM thoughts ORDER BY rowid").all()).toEqual(before.thoughts);
    expect(f.db.query("SELECT id FROM runs ORDER BY rowid").all()).toEqual(before.runs);
    expect(f.db.query("SELECT id FROM responses ORDER BY rowid").all()).toEqual(before.responses);
  } finally { for (const w of workers) w.instance.pause(); await Promise.all(workers.map(w => w.instance.drain())); }
},null));

test("creation receipt replay and Evolve Stop use durable origins on a reopened database connection", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned restart contribution"});
  if (!admission.contribution) throw new Error("Expected contribution");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const args = {parentId:admission.contribution.id,text:"Owned restart development",sourceIds:[]};
  let content: string | null = null;
  const w = f.nativeWorker(async turn => {
    const result = await turn.call("thoughtloom_development",args);
    expect(result.status).toBe(200); content = result.content;
    entered.resolve(); await release.promise;
    return "interrupted";
  });
  let flight: Promise<void> = Promise.resolve();
  for (let i=0;i<12;i++) {
    flight = w.instance.tick(admission.run.id);
    if (await Promise.race([entered.promise.then(() => true),flight.then(() => false)])) break;
  }
  await bounded(entered.promise,"restart development receipt");
  const child = issued(f.db,admission.run.id)[0]; if (!child) throw new Error("Expected development");
  const ownerIds = [oneOwner(f.db,admission.contribution.id).id,oneOwner(f.db,child).id];
  const reopened = new Database(f.db.filename);
  try {
    const runs = new SqliteRunRepository(reopened,f.sources), prompt = w.client.prompts[0];
    if (!prompt) throw new Error("Expected replayable native prompt");
    const replay = nativeWorkflowWorker(reopened,f.sources,f.directory,async () => {});
    expect(replay.instance.workflowToolBroker.invoke({sessionId:prompt.sessionID,promptId:prompt.id,requestId:"request-1",
      messageId:`${prompt.id}-tool-1`,toolCallId:"call-1",tool:"thoughtloom_development",arguments:args},ownedWorkflowService,() => {})).toBe(content);
    expect([oneOwner(reopened,admission.contribution.id).id,oneOwner(reopened,child).id]).toEqual(ownerIds);
    runs.stop(admission.run.id);
    expect(ownerIds.map(id => runs.get(id)?.status)).toEqual(["interrupted","interrupted"]);
  } finally { reopened.close(); release.resolve(); await bounded(flight,"restart workflow cleanup"); }
}));

test("Evolve Stop fences a held discovery native result before it can create a connection", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned native-stop contribution"});
  if (!admission.contribution) throw new Error("Expected contribution");
  const owner = oneOwner(f.db,admission.contribution.id);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const w = f.nativeWorker(async () => {
    entered.resolve(); await release.promise;
    return "interrupted";
  });
  let flight: Promise<void> = Promise.resolve();
  for (let i=0;i<12;i++) {
    flight = w.instance.tick(owner.id);
    const reached = await Promise.race([entered.promise.then(() => true),flight.then(() => false)]);
    if (reached) break;
  }
  try {
    await bounded(entered.promise,"held discovery callback");
    f.runs.stop(admission.run.id);
    const prompt = w.client.prompts[0];
    if (!prompt) throw new Error("Expected protected discovery prompt");
    expect(w.instance.workflowToolBroker.authorize({sessionId:prompt.sessionID,promptId:prompt.id,requestId:"late-request",results:[]},
      "http://127.0.0.1:44991",() => {})).toBe(false);
    release.resolve();
    await bounded(flight,"fenced discovery callback");
    expect(f.run(owner.id).status).toBe("interrupted");
    expect(f.db.query("SELECT id FROM connections").all()).toEqual([]);
    expect(f.steps.steps(owner.id).at(-1)?.envelope).toBeNull();
    expect(f.runs.reply(owner.id)).toBeNull();
    expect(w.client.scriptErrors).toEqual([]);
  } finally { release.resolve(); await bounded(flight,"native callback cleanup"); }
}));

test("a media interpretation gets its own discovery owner, not the source descriptor", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:`media-import:${f.source.mediaSource.id}`});
  const w = f.nativeWorker(async turn => {
    await nativeTool(turn,"thoughtloom_title_fill",{title:"Owned source"});
    await nativeTool(turn,"thoughtloom_interpretation",{text:"Owned searchable image interpretation",sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"Source summarized"});
  });
  await f.until(w.instance,run.id,() => issued(f.db,run.id).length === 1);
  const childId = issued(f.db,run.id)[0];
  if (!childId) throw new Error("Expected the committed media interpretation");
  expect(f.store.getThought(childId)).toMatchObject({kind:"ai-interpretation",parentId:f.source.id,text:"Owned searchable image interpretation"});
  const owner = oneOwner(f.db,childId);
  expect(owners(f.db,f.source.id).map(item => item.id)).toEqual([run.id]);
  await f.finish(w.instance,run.id);
  await w.instance.tick(run.id);
  expect(owners(f.db,childId).map(item => item.id)).toEqual([owner.id]);
},null));

test("Evolve admission atomically retains a discovery owner for its new contribution", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned initial contribution"});
  const contribution = admission.contribution;
  if (!contribution) throw new Error("Expected a contribution");
  expect(f.store.getThought(contribution.id)).toMatchObject({kind:"user-contribution",text:"Owned initial contribution"});
  expect(f.run(admission.run.id).status).toBe("queued");
  expect(oneOwner(f.db,contribution.id).status).toBe("queued");
}));

test("Evolve contribution and every development acquire independent discovery owners before completion", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned contribution"});
  const contribution = admission.contribution;
  if (!contribution) throw new Error("Expected a contribution");
  f.titles.setUser("user",contribution.id,"Owned contribution");
  const w = f.nativeWorker(async turn => {
    for (let index=0;index<2;index++) await nativeTool(turn,"thoughtloom_development",{parentId:contribution.id,text:`Owned development ${index}`,sourceIds:[]});
    await nativeCompletion(turn,"thoughtloom_complete_evolve",{reply:"Conversation complete"});
  });
  await f.until(w.instance,admission.run.id,() => issued(f.db,admission.run.id).length === 2);
  const developments = issued(f.db,admission.run.id);
  expect(developments).toHaveLength(2);
  const discovery = [contribution.id,...developments].map(id => oneOwner(f.db,id));
  expect(new Set(discovery.map(item => item.id)).size).toBe(3);
  await f.finish(w.instance,admission.run.id);
  expect(f.runs.reply(admission.run.id)?.text).toBe("Conversation complete");
  for (const id of [contribution.id,...developments.slice(0,1)]) expect(owners(f.db,id)).toHaveLength(1);
  // The latest development also keeps the existing separate ordinary follow-up weave.
  const latest = developments[1];
  if (!latest) throw new Error("Expected latest development");
  expect(owners(f.db,latest)).toHaveLength(2);
}));

test("Stop on Evolve interrupts related discovery and fences a held local judgment without undoing connections", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Owned stoppable contribution"});
  const contribution = admission.contribution;
  if (!contribution) throw new Error("Expected a contribution");
  const evolveEntered = Promise.withResolvers<void>(), evolveRelease = Promise.withResolvers<void>();
  const evolve = f.nativeWorker(async turn => {
    await nativeTool(turn,"thoughtloom_development",{parentId:contribution.id,text:"Owned saved development",sourceIds:[]});
    evolveEntered.resolve(); await evolveRelease.promise;
    return "interrupted";
  });
  let evolveFlight: Promise<void> = Promise.resolve();
  for (let i=0;i<12;i++) {
    evolveFlight = evolve.instance.tick(admission.run.id);
    const reached = await Promise.race([evolveEntered.promise.then(() => true),evolveFlight.then(() => false)]);
    if (reached) break;
  }
  await bounded(evolveEntered.promise,"development receipt");
  const development = issued(f.db,admission.run.id)[0];
  if (!development) throw new Error("Expected the saved development");
  const contributionOwner = oneOwner(f.db,contribution.id), developmentOwner = oneOwner(f.db,development);
  f.store.saveConnection({id:"prior-connection",fromId:contribution.id,toId:f.subjectId,category:"related",proposedBy:"ai",explanation:"Already saved",sourceIds:[]});
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const {instance:discovery,client} = nativeWorkflowWorker(f.db,f.sources,f.directory,
    turn => nativeCompletion(turn,"thoughtloom_complete_weave",{reply:"unused"}),
    {screening:{identity:"owned-stop-screen",async judge() { entered.resolve(); await release.promise; return 1; }}});
  const flight = discovery.tick(contributionOwner.id);
  try {
    await bounded(entered.promise,"discovery screening entry");
    const service = new RunService({...f.sources,repository:f.runs,dispatcher:{submit:async () => {},observe:async () => "running"}});
    service.stop("user",admission.run.id);
    release.resolve(); await bounded(flight,"stopped discovery flight");
    await discovery.tick(contributionOwner.id);
    expect(f.run(admission.run.id).status).toBe("interrupted");
    expect(f.run(contributionOwner.id).status).toBe("interrupted");
    expect(f.run(developmentOwner.id).status).toBe("interrupted");
    expect(client.prompts).toEqual([]);
    expect(f.runs.reply(contributionOwner.id)).toBeNull();
    expect(f.store.getConnection("prior-connection")).toMatchObject({id:"prior-connection",proposedBy:"ai"});
  } finally {
    release.resolve(); evolveRelease.resolve();
    await bounded(flight,"discovery cleanup"); await bounded(evolveFlight,"Evolve cleanup");
    discovery.pause(); await discovery.drain();
  }
}));
