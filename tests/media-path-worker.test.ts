import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { MarkdownImportWorker } from "../src/agent/import-worker";
import type { AgentBinding, ImportObservation, PersistedPrompt } from "../src/agent/opencode-adapter";
import { allowsNativeTools } from "../src/agent/binding";
import { initialWorkerPrompt } from "../src/agent/worker-prompts";
import { exportToolAgent, exportToolPermissions } from "../src/domain/export-tools";
import { SearchService } from "../src/domain/search";
import { SqliteAgentBindings } from "../src/storage/agent-binding";
import { SqliteMediaAdmissions } from "../src/storage/media-admission";
import { SqliteSearchRepository } from "../src/storage/search";
import { SqliteAgentInstructions } from "../src/storage/agent-instructions";
import { SqliteExportTools } from "../src/storage/export-tools";
import { SqliteRunWorkerState } from "../src/storage/run-worker";
import { bounded } from "./fixtures/media-files";
import { mediaPathFixture, pathBinding, promptStrings, type MediaPathFixture } from "./fixtures/media-path-worker";
import type { NativeWorkflowTestTurn } from "./fixtures/evolve-native-client";
import { nativeCompletion, nativeTool } from "./fixtures/native-workflow-worker";

const weave = (turn: NativeWorkflowTestTurn, reply: string) => nativeCompletion(turn,"thoughtloom_complete_weave",{reply});
const evolve = (turn: NativeWorkflowTestTurn, reply: string) => nativeCompletion(turn,"thoughtloom_complete_evolve",{reply});
async function interpret(turn: NativeWorkflowTestTurn, text: string, reply: string) {
  expect(await nativeTool(turn,"thoughtloom_interpretation",{text,sourceIds:[]})).toMatchObject({type:"interpretation"});
  await weave(turn,reply);
}
function expectInterpretationReceipt(f: MediaPathFixture, runId: string, id: string) {
  const receipt = f.db.query<{result:string;format:string},[string]>(`SELECT r.result_json AS result,r.format
    FROM run_operation_receipts r JOIN native_workflow_tool_receipts n ON n.run_id=r.run_id AND n.operation_id=r.operation_id
    WHERE r.run_id=? AND n.tool='thoughtloom_interpretation' AND n.disposition='accepted'`).get(runId);
  expect(receipt?.format).toBe("native");
  expect(JSON.parse(receipt?.result ?? "null")).toMatchObject({type:"interpretation",thought:{id}});
  expect(f.steps.steps(runId)).toEqual([expect.objectContaining({state:"completed",envelope:null,result:null})]);
}

test("normal Weaver reopens a retained source by its shared absolute file path", async () => mediaPathFixture(async f => {
  f.titles.setUser("user",f.subjectId,"Comparison");
  const run = f.ops.admitWeave("user",{subjectId:f.subjectId,triggerId:"compare-retained-source"});
  const w = f.nativeWorker(async turn => {
    expect(await nativeTool(turn,"thoughtloom_read_thought",{id:f.source.id})).toMatchObject({
      thought:{mediaSource:{name:f.source.mediaSource.name}},originals:[{thoughtId:f.source.id,path:f.path}],
    });
    await weave(turn,"Compared the source.");
  });
  await f.finish(w.instance,run.id);
  expect(w.client.scriptErrors).toEqual([]);
  expect(w.client.prompts).toHaveLength(1);
  const initial = w.client.prompts[0];
  if (!initial) throw new Error("Expected one native prompt");
  expect(initial.text).toContain(f.subjectId);
  expect(f.capabilities.fullReadWitnesses(run.id)).toContainEqual({kind:"thought",id:f.source.id});
  expect(Array.from(await readFile(f.path))).toEqual(Array.from(f.bytes));
  expect(f.requestedSources).toEqual([f.source.mediaSource.id]);
  expect(promptStrings(initial.text).join(" ")).toMatch(/(?:open|read|inspect).*(?:file|original)|(?:file|original).*(?:open|read|inspect)/i);
  expect(promptStrings(initial.text).some(text => text.includes(f.path))).toBe(false);
  expect(f.run(run.id).status).toBe("completed");
}));

test("initial media weaving requests a summary and publishes its searchable interpretation through normal operations", async () => mediaPathFixture(async f => {
  f.titles.setUser("user",f.source.id,"Image label");
  const run = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:`media-import:${f.source.mediaSource.id}`});
  const summary = "Chromatic fixture summary: a red region beside a blue region.";
  const w = f.nativeWorker(turn => interpret(turn,summary,"Saved the source summary."));
  await f.finish(w.instance,run.id);
  expect(w.client.scriptErrors).toEqual([]);
  expect(f.run(run.id).status).toBe("completed");
  const initial = w.client.prompts[0];
  if (!initial) throw new Error("Expected the ordinary initial Weaver prompt");
  const instructions = promptStrings(initial.text).join(" ");
  expect(instructions).toContain(f.path);
  expect(instructions).toMatch(/summari[sz]e|summary/i);
  expect(instructions).toMatch(/(?:open|read|inspect).*(?:file|original)|(?:file|original).*(?:open|read|inspect)/i);
  expect(f.requestedSources).toEqual([f.source.mediaSource.id]);
  expect(f.store.getThought(f.source.id)).toEqual({...f.source,title:"Image label",titleAuthor:"user"});
  expect(Array.from(await readFile(f.path))).toEqual(Array.from(f.bytes));
  const children = f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id);
  expect(children).toHaveLength(1);
  const child = children[0];
  if (!child) throw new Error("Expected the saved interpretation child");
  expect(child).toMatchObject({author:"ai",kind:"ai-interpretation",text:summary,parentId:f.source.id});
  expectInterpretationReceipt(f,run.id,child.id);
  expect(new SearchService(new SqliteSearchRepository(f.db)).search({actor:"user",mode:"normal"},"chromatic"))
    .toContainEqual(expect.objectContaining({kind:"thought",id:child.id}));
  expect(f.runs.reply(run.id)).toMatchObject({text:"Saved the source summary.",state:"complete"});
  await w.instance.tick(run.id);
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id)).toEqual(children);
},null));

test("saved media interpretation with no title fails without losing the model outcome", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:`media-import:${f.source.mediaSource.id}`});
  const w = f.nativeWorker(turn => interpret(turn,"Owned source interpretation","Source interpreted."));
  await f.finish(w.instance,run.id);
  expect(f.run(run.id).status).toBe("failed");
  expect(f.store.getThought(f.source.id)?.title).toBeNull();
  expect(f.runs.reply(run.id)).toMatchObject({text:"Source interpreted.",state:"interrupted"});
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id))
    .toContainEqual(expect.objectContaining({text:"Owned source interpretation"}));
},null));

test("failed source weaving retries the retained original through the normal worker", async () => mediaPathFixture(async f => {
  const media = new SqliteMediaAdmissions(f.db,f.sources), sourceId = f.source.mediaSource.id;
  const metadata = f.db.query("SELECT rowid,* FROM media_sources ORDER BY rowid").all();
  const first = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:`media-import:${sourceId}`});
  const failed = f.nativeWorker(turn => weave(turn,"The original could not be understood."));
  failed.client.holdOutput = true;
  await f.until(failed.instance,first.id,() => failed.client.hasHeldOutput(first.id));
  expect(f.runs.reply(first.id)).toBeNull();
  expect(() => media.retry("user",sourceId,"retained-retry")).toThrow("Previous source processing is still active or unresolved");
  expect(f.db.query("SELECT id FROM runs WHERE weave_subject_id=?").all(f.source.id)).toEqual([{id:first.id}]);
  failed.client.holdOutput = false;
  await f.finish(failed.instance,first.id);
  expect(failed.client.scriptErrors).toEqual([]);
  expect(f.run(first.id).status).toBe("failed");
  expect(f.steps.cancellation(first.id)).toBe("settled"); // A verified terminal failure needs no additional remote interruption.
  expect(failed.client.prompts).toHaveLength(1);
  const initial = failed.client.prompts[0], failureReply = f.runs.reply(first.id);
  if (!initial || !failureReply) throw new Error("Expected the failed source prompt and retained limitation reply");
  expect(promptStrings(initial.text)).toContain(f.path);
  expect(failureReply).toMatchObject({text:"The original could not be understood.",state:"complete",thoughtIds:[f.source.id]});
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id)).toEqual([]);
  expect(f.store.getThought(f.source.id)).toEqual(f.source);
  expect(Array.from(await readFile(f.path))).toEqual(Array.from(f.bytes));
  expect(failed.client.interrupts.size).toBe(0);

  const retry = media.retry("user",sourceId,"retained-retry");
  f.titles.setUser("user",f.source.id,"Image label");
  expect(retry.id).not.toBe(first.id);
  expect(f.ops.weaveIntent(retry.id)).toEqual({subjectId:f.source.id,triggerId:`media-retry:${sourceId}:retained-retry`});
  expect(media.retry("user",sourceId,"retained-retry")).toEqual(retry);
  expect(() => media.retry("user",sourceId,"concurrent-retry")).toThrow("Previous source processing is still active or unresolved");
  const summary = "The retained image contains a red region beside a blue region.";
  const retried = f.nativeWorker(turn => interpret(turn,summary,"Saved the retained source summary."));
  await f.finish(retried.instance,retry.id);
  expect(retried.client.scriptErrors).toEqual([]);
  expect(f.run(retry.id).status).toBe("completed");
  expect(retried.client.prompts).toHaveLength(1);
  const retryInitial = retried.client.prompts[0];
  if (!retryInitial) throw new Error("Expected the retry's normal initial prompt");
  expect(promptStrings(retryInitial.text)).toContain(f.path);
  expect(f.requestedSources).toEqual([sourceId,sourceId]);
  const children = f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id);
  expect(children).toHaveLength(1);
  const child = children[0];
  if (!child) throw new Error("Expected the retry's canonical interpretation");
  expect(child).toMatchObject({author:"ai",kind:"ai-interpretation",text:summary,parentId:f.source.id});
  expectInterpretationReceipt(f,retry.id,child.id);
  expect(f.runs.reply(retry.id)).toMatchObject({text:"Saved the retained source summary.",state:"complete",thoughtIds:[f.source.id,child.id]});
  expect(f.runs.reply(first.id)).toEqual(failureReply);

  expect(media.retry("user",sourceId,"retained-retry")).toEqual(f.run(retry.id));
  expect(() => media.retry("user",sourceId,"duplicate-summary")).toThrow("Source already has an initial interpretation; use Evolve");
  await bounded(failed.instance.tick(first.id),"settled failed-source replay");
  await bounded(retried.instance.tick(retry.id),"completed source retry replay");
  expect(failed.client.prompts).toHaveLength(1);
  expect(retried.client.prompts).toHaveLength(1);
  expect(f.db.query("SELECT id FROM runs WHERE weave_subject_id=? ORDER BY rowid").all(f.source.id)).toEqual([{id:first.id},{id:retry.id}]);
  expect(f.db.query("SELECT rowid,* FROM media_sources ORDER BY rowid").all()).toEqual(metadata);
  expect(f.store.getThought(f.source.id)).toEqual({...f.source,title:"Image label",titleAuthor:"user"});
  expect(Array.from(await readFile(f.path))).toEqual(Array.from(f.bytes));
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id)).toEqual(children);
}));

test("Evolve receives the eligible ancestor's original path and exact user clarification", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.source.id,text:"Explain the color contrast."});
  if (!admission.contribution) throw new Error("Expected contribution");
  f.titles.setUser("user",admission.contribution.id,"Color contrast");
  const w = f.nativeWorker(turn => evolve(turn,"The recorded original informed this reply."));
  await f.finish(w.instance,admission.run.id);
  expect(f.run(admission.run.id).status).toBe("completed");
  const initial = w.client.prompts[0];
  if (!initial) throw new Error("Expected an ordinary Evolve initial prompt");
  const clarification = f.source.mediaSource.clarification;
  if (clarification === null) throw new Error("Expected test-owned exact user clarification");
  const strings = promptStrings(initial.text);
  expect(strings.some(text => text.includes(f.path))).toBe(true);
  expect(strings).toContain(clarification);
  expect(f.requestedSources).toEqual([f.source.mediaSource.id]);
  expect(f.runs.reply(admission.run.id)).toMatchObject({text:"The recorded original informed this reply.",state:"complete"});
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.kind === "ai-interpretation")).toEqual([]);
}));

test("Evolve can reopen an independently read eligible supporting original without exposing paths in ordinary records", async () => mediaPathFixture(async f => {
  const admission = f.admissions.admit("user","evolve",{parentId:f.subjectId,text:"Use the retained source as a comparison."});
  if (!admission.contribution) throw new Error("Expected contribution");
  f.titles.setUser("user",admission.contribution.id,"Source comparison");
  const w = f.nativeWorker(async turn => {
    expect(await nativeTool(turn,"thoughtloom_read_thought",{id:f.source.id})).toMatchObject({originals:[{thoughtId:f.source.id,path:f.path}]});
    await evolve(turn,"Compared the supporting original.");
  });
  await f.finish(w.instance,admission.run.id);
  expect(w.client.prompts).toHaveLength(1);
  const initial = w.client.prompts[0];
  if (!initial) throw new Error("Expected the native supporting-source prompt");
  expect(promptStrings(initial.text).some(text => text.includes(f.path))).toBe(false);
  expect(f.requestedSources).toEqual([f.source.mediaSource.id]);
  expect(JSON.stringify(f.store.getThought(f.source.id))).not.toContain(f.directory);
  expect(f.capabilities.fullReadWitnesses(admission.run.id)).toContainEqual({kind:"thought",id:f.source.id});
  expect(f.run(admission.run.id).status).toBe("completed");
}));

test("rejecting then restoring a source fences a held scoped path read and its late publication", async () => mediaPathFixture(async f => {
  const run = f.ops.admitWeave("user",{subjectId:f.subjectId,triggerId:"held-source-read"});
  const w = f.nativeWorker(async turn => {
    const read = await turn.call("thoughtloom_read_thought",{id:f.source.id},true);
    expect(read).toEqual({status:403,content:null});
    return "interrupted";
  });
  await f.until(w.instance,run.id,() => f.steps.steps(run.id)[0]?.input !== null);
  const hold = f.holdPath(), before = f.run(run.id);
  let flight: Promise<void> | undefined;
  try {
    let boundary = "tick-completed";
    for (let tick = 0; tick < 8 && boundary !== "path-entered"; tick++) {
      flight = w.instance.tick(run.id);
      boundary = await bounded(Promise.race([hold.entered.then(() => "path-entered"),flight.then(() => "tick-completed")]),"scoped path read entry");
    }
    expect(boundary).toBe("path-entered");
    if (!flight) throw new Error("Expected the actual worker's held path read");
    // Before returning file access, track the source against rejection but do not witness a full read.
    expect(f.db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id=?").get(run.id,f.source.id))
      .toEqual({full_read:0});
    f.rejection.rejectThought("user",f.source.id);
    expect(f.run(run.id)).toMatchObject({status:"interrupted",generation:before.generation + 1});
    f.rejection.restoreThought("user",f.source.id);
    hold.release();
    await bounded(flight,"revoked shared-file callback");
    await w.instance.tick(run.id);
    expect(w.client.scriptErrors).toEqual([]);
    expect(w.client.receipts).toEqual([]);
    expect(f.db.query(`SELECT disposition,content FROM native_workflow_tool_receipts
      WHERE run_id=? AND tool='thoughtloom_read_thought'`).all(run.id)).toEqual([{disposition:"refused-no-effect",content:null}]);
    expect(f.capabilities.fullReadWitnesses(run.id)).not.toContainEqual({kind:"thought",id:f.source.id});
    expect(f.run(run.id).status).toBe("interrupted");
    expect(w.client.prompts).toHaveLength(1);
    expect(f.runs.reply(run.id)).toBeNull();
    expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.subjectId)).toEqual([]);
    expect(Array.from(await readFile(f.path))).toEqual(Array.from(f.bytes));
  } finally { hold.release(); if (flight) await bounded(flight,"held path fixture release"); }
}));

test("Search Export and Markdown segmentation receive no original path or native file access", async () => mediaPathFixture(async f => {
  const exported = f.exports.admit("user",{request:"Describe the recorded source metadata."});
  const claim = f.runs.claim(exported.id), bindings = new SqliteAgentBindings(f.db);
  const binding: AgentBinding = {...pathBinding(exported,"/tmp/opencode/guarded-media-export"),exportAgent:exportToolAgent,permissions:exportToolPermissions};
  const {input,promptId} = new SqliteRunWorkerState(f.db,f.sources).prepareInitial(claim,context => initialWorkerPrompt(context,binding));
  if (input === null) throw new Error("Expected a prepared native Export prompt");
  expect(input).not.toContain(f.directory);
  bindings.bind(exported.id,binding,claim);
  bindings.acknowledgeExportProtection(claim);
  bindings.assertActive(claim,{promptId,input},"submit");
  const tools = new SqliteExportTools(f.db,f.sources.logger), key = {sessionId:exported.sessionId,promptId,requestId:"descriptor-request"}, guard = () => {};
  expect(tools.authorize({...key,results:[]},binding.serviceUrl,guard)).toBe(true);
  const descriptorRead = tools.invoke({...key,messageId:"descriptor-message",toolCallId:"descriptor-call",
    tool:"thoughtloom_read_thought",arguments:{id:f.source.id}},binding.serviceUrl,guard);
  expect(descriptorRead).toContain(f.source.mediaSource.name);
  expect(descriptorRead).not.toContain(f.directory);
  expect(bindings.get(exported.id)?.permissions).toEqual(exportToolPermissions);

  const sessions = f.store.searchSessions(f.sources), session = sessions.create("user","path-search",{}).session;
  const composer = sessions.openComposer("user",session.id);
  const turn = sessions.admitTurn("user",session.id,"path-turn",{text:"Read the source metadata.",startingThoughtIds:[f.source.id],
    requestClock:{at:f.sources.now(),timeZone:"UTC"},composerId:composer.composerId,contextToken:composer.contextToken});
  const searchWorker = f.nativeWorker(async turn => {
    const descriptor = await nativeTool(turn,"thoughtloom_read_thought",{id:f.source.id});
    expect(JSON.stringify(descriptor)).toContain(f.source.mediaSource.name);
    expect(JSON.stringify(descriptor)).not.toContain(f.directory);
    expect(await nativeTool(turn,"thoughtloom_submit_search_reply",{reply:"Read the descriptor only.",disposition:"done",sourceThoughtIds:[]}))
      .toMatchObject({ok:true,status:"staged"});
  });
  await f.finish(searchWorker.instance,turn.run.id);
  expect(f.run(turn.run.id).status).toBe("completed");
  expect(searchWorker.client.scriptErrors).toEqual([]);
  expect(searchWorker.client.prompts).toHaveLength(1);
  for (const prompt of searchWorker.client.prompts) expect(prompt.text).not.toContain(f.directory);
  const searchBinding = bindings.get(turn.run.id);
  expect(searchBinding?.permissions[0]).toEqual({action:"*",resource:"*",effect:"deny"});
  expect(searchBinding && allowsNativeTools(searchBinding)).toBe(false);

  const batch = f.imports.createBatch("user","path-segmentation");
  const file = f.imports.admitFile("user",batch.id,"markdown-file","note.md",new TextEncoder().encode("A test-owned paragraph.\n\nAnother paragraph."));
  const submitted: PersistedPrompt[] = [];
  const segmenter = new MarkdownImportWorker({db:f.db,...f.sources,native:bindings => ({
    bindingFor:async run => pathBinding(run,"/tmp/opencode/segmentation-fixture"),
    ensureSession:async () => {},
    submit:async (claim,_binding,prompt) => {
      bindings.assertImportPreparation(claim,[prompt]); bindings.recordImportSubmission(claim,prompt); submitted.push(prompt);
    },
    observe:async (): Promise<ImportObservation> => ({state:"pending"}),
    cancel:async (): Promise<"pending" | "settled"> => "pending",
  })});
  try {
    const work = segmenter.candidates(0,null,10).items.find(item => item.runId === file.runId);
    if (!work) throw new Error("Expected admitted native segmentation work");
    await bounded(segmenter.tick(work),"restricted segmentation prompt");
    expect(submitted).toHaveLength(1);
    const prompt = submitted[0];
    if (!prompt) throw new Error("Expected an actual segmentation submission");
    expect(prompt.input).not.toContain(f.directory);
    expect(new SqliteAgentBindings(f.db).get(work.runId)?.permissions).toEqual([{action:"*",resource:"*",effect:"deny"}]);
    expect(f.requestedSources).toEqual([]);
  } finally { segmenter.pause(); }
}));

for (const trigger of ["media-import", "reinterpret"] as const) test(`${trigger} weaving uses the Weaver guidance`, async () => mediaPathFixture(async f => {
  new SqliteAgentInstructions(f.db).save({weaver:"MEDIA-WEAVER-GUIDANCE",evolve:"EVOLVE-GUIDANCE",search:"SEARCH-GUIDANCE",export:"EXPORT-GUIDANCE",revision:0});
  const run = f.ops.admitWeave("user",{subjectId:f.source.id,triggerId:trigger === "reinterpret" ? "reinterpret:owned-test" : `media-import:${f.source.mediaSource.id}`});
  const w = f.nativeWorker(turn => weave(turn,"owned result"));
  const entries = new Map<string,string>();
  w.client.instructionList = async () => [...entries].map(([key,value]) => ({key,value}));
  w.client.instructionPut = async input => { if (typeof input.value !== "string") throw new Error("Expected text guidance"); entries.set(input.key,input.value); };
  w.client.instructionRemove = async input => { entries.delete(input.key); };
  let atPrompt: string[] | undefined;
  const prompt = w.client.prompt.bind(w.client);
  w.client.prompt = async input => { atPrompt = [...entries.values()]; return prompt(input); };
  await f.until(w.instance,run.id,() => w.client.prompts.length === 1);
  expect(atPrompt).toEqual(["MEDIA-WEAVER-GUIDANCE"]);
  const session = w.client.sessions.get(w.client.prompts[0]?.sessionID ?? "");
  expect(session?.permissions[0]).toEqual({action:"*",resource:"*",effect:"allow"});
  const binding = new SqliteAgentBindings(f.db).get(run.id);
  expect(session?.permissions).toEqual(binding?.permissions);
  expect(binding && allowsNativeTools(binding)).toBe(true);
},null));

test("Markdown segmentation does not receive any saved agent guidance", async () => mediaPathFixture(async f => {
  new SqliteAgentInstructions(f.db).save({weaver:"PRIVATE-WEAVER",evolve:"PRIVATE-EVOLVE",search:"PRIVATE-SEARCH",export:"PRIVATE-EXPORT",revision:0});
  const batch = f.imports.createBatch("user","guidance-exclusion");
  const file = f.imports.admitFile("user",batch.id,"markdown-file","note.md",new TextEncoder().encode("One test paragraph.\n\nAnother test paragraph."));
  const submitted: PersistedPrompt[] = [];
  const segmenter = new MarkdownImportWorker({db:f.db,...f.sources,native:bindings => ({
    bindingFor:async run => pathBinding(run,"/tmp/opencode/segmentation-fixture"), ensureSession:async () => {},
    submit:async (claim,_binding,prompt) => { bindings.assertImportPreparation(claim,[prompt]); bindings.recordImportSubmission(claim,prompt); submitted.push(prompt); },
    observe:async (): Promise<ImportObservation> => ({state:"pending"}), cancel:async (): Promise<"pending" | "settled"> => "pending",
  })});
  try {
    const work = segmenter.candidates(0,null,10).items.find(item => item.runId === file.runId);
    if (!work) throw new Error("Expected test-owned segmentation work");
    await bounded(segmenter.tick(work),"segmentation guidance exclusion");
    expect(submitted).toHaveLength(1);
    for (const sentinel of ["PRIVATE-WEAVER","PRIVATE-EVOLVE","PRIVATE-SEARCH","PRIVATE-EXPORT"]) expect(submitted[0]?.input).not.toContain(sentinel);
    expect(new SqliteAgentBindings(f.db).get(work.runId)?.permissions).toEqual([{action:"*",resource:"*",effect:"deny"}]);
  } finally { segmenter.pause(); }
}));

test("clearing a media title schedules title-only work without reopening or resummarizing the source", async () => mediaPathFixture(async f => {
  f.titles.setUser("user",f.source.id,"User label");
  f.titles.setUser("user",f.source.id,null);
  const invitation = f.db.query<{id:string},[string]>("SELECT id FROM runs WHERE kind='weave' AND weave_subject_id=? ORDER BY rowid DESC LIMIT 1").get(f.source.id);
  if (!invitation) throw new Error("Expected the normal title-clear invitation");
  const w = f.nativeWorker(async turn => {
    expect(turn.tools).toEqual(["thoughtloom_complete_weave","thoughtloom_title_fill"]);
    expect(await nativeTool(turn,"thoughtloom_title_fill",{title:"Two colored regions"})).toMatchObject({status:"filled"});
    await weave(turn,"Regenerated the title only.");
  });
  await f.finish(w.instance,invitation.id);
  expect(f.run(invitation.id).status).toBe("completed");
  expect(f.store.getThought(f.source.id)).toMatchObject({title:"Two colored regions",titleAuthor:"ai"});
  expect(w.client.prompts).toHaveLength(1);
  for (const prompt of w.client.prompts) expect(prompt.text).not.toContain(f.directory);
  expect(f.requestedSources).toEqual([]);
  expect(f.rejection.listThoughts({actor:"user",mode:"normal"}).filter(thought => thought.parentId === f.source.id)).toEqual([]);
}));
