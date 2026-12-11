import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NativeWorkflowRefusal, nativeWorkflowDigest, nativeWorkflowOperationId, type NativeWorkflowActionContext, type NativeWorkflowEffect,
  type NativeWorkflowPublication } from "../src/domain/native-workflow-tools";
import { RunFenceError, RunForbiddenError } from "../src/domain/run";
import { protocolJson } from "../src/domain/run-protocol";
import { createLogger } from "../src/logging";
import { SqliteNativeWorkflowTools } from "../src/storage/native-workflow-tools";
import { admitNativeWorkflowTools, migrateNativeWorkflowTools, sealNativeWorkflowInitialThoughts } from "../src/storage/native-workflow-tools-schema";
import { readRun } from "../src/storage/run-record";
import { migrateSearchNativeDiscovery } from "../src/storage/search-migration";
import { SqliteSearchToolActions, searchReplyTool, searchToolNames, searchToolReply, searchToolRequest, type SearchToolReadRequest } from "../src/storage/search-tool-actions";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";

function fixture(action: (db: Database, store: SqliteStore, tools: SqliteSearchToolActions, open: (key: string, mode?: "native" | "legacy") => {
  claim: { runId: string; generation: number }; promptId: string; sessionId: string;
}) => void): void {
  const db = new Database(":memory:");
  try {
    migrate(db);
    immediate(db,() => {
      migrateNativeWorkflowTools(db);
      migrateSearchNativeDiscovery(db);
    });
    let sequence = 0;
    const sources = { id: () => `fixture-${++sequence}`, now: () => "2030-01-01T12:00:03.000Z", logger: createLogger("error", () => {}) };
    const store = new SqliteStore(db), sessions = store.searchSessions(sources);
    for (const [id,text] of [["target","cobalt target"],["second-target","amber target"],["rejected","cobalt rejected"]]) {
      store.saveThought({ id, text, title: null, titleAuthor: null, author: "user", kind: "captured-original",
        createdAt: sources.now(), origin: "fixture", parentId: null, sourceIds: [] });
    }
    db.run("INSERT INTO rejected_thoughts VALUES ('rejected')");
    action(db,store,new SqliteSearchToolActions(db,sources), (key,mode = "native") => {
      const session = sessions.create("user",key,{}).session;
      const draft = sessions.openComposer("user",session.id);
      const run = sessions.admitTurn("user",session.id,`${key}-turn`, { text: `question for ${key}`, startingThoughtIds: [],
        requestClock:{ at:"2030-01-01T12:00:00Z",timeZone:"UTC" }, composerId:draft.composerId,contextToken:draft.contextToken }).run;
      const row = db.query<{ promptId: string; nativeSessionId: string }, [string]>(
        "SELECT prompt_id AS promptId,session_id AS nativeSessionId FROM runs WHERE id=?").get(run.id);
      if (!row) throw new Error("Search admission did not retain its identity");
      immediate(db,() => {
        if (mode === "native") admitNativeWorkflowTools(db,run.id,searchToolNames,false);
        db.run("UPDATE run_steps SET input='owned native input' WHERE prompt_id=?",[row.promptId]);
        if (mode === "native") sealNativeWorkflowInitialThoughts(db,{runId:run.id,generation:0},row.promptId,[]);
        db.run(`INSERT INTO agent_bindings(run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version)
          VALUES (?,?,'https://fixture.invalid','/owned','{}',
            COALESCE((SELECT permissions_json FROM native_workflow_tool_runs WHERE run_id=?),'[]'),1)`,[run.id,row.nativeSessionId,run.id]);
        if (mode === "native") db.run("UPDATE native_workflow_tool_runs SET protected=1 WHERE run_id=?",[run.id]);
        db.run("UPDATE run_steps SET state='submitting',submit_owner='owned submitter' WHERE prompt_id=?",[row.promptId]);
        db.run("UPDATE runs SET status='running',generation=1 WHERE id=?",[run.id]);
      });
      return { claim:{runId:run.id,generation:1},promptId:row.promptId,sessionId:session.id };
    });
  } finally { db.close(); }
}

const readThought = (id: string): SearchToolReadRequest => ({capability:"readThought",arguments:{id}});
const find: SearchToolReadRequest = {capability:"findThoughts",arguments:{
  query:"cobalt",authors:[],kinds:[],from:null,until:null,sort:"oldest",limit:10,cursor:null,
}};
const delivered = new Set(["target"]);
const noReads = new Set<string>();
const submission = searchToolReply({reply:"The captured note has cobalt.",disposition:"awaiting-user",sourceThoughtIds:["target"]});
const addTool = "thoughtloom_add_discovery";
type OwnedPrompt = Pick<NativeWorkflowActionContext,"claim" | "promptId">;
type GuardedContext = NativeWorkflowActionContext & {
  readonly authority: { readonly mode: "guarded"; readonly requestId: string; readonly messageId: string; readonly toolCallId: string };
};

function occurrence(db: Database, {claim,promptId}: OwnedPrompt, ordinal: number, tool: string, args: unknown,
  results: NativeWorkflowActionContext["results"] = []): GuardedContext {
  const run = readRun(db,claim.runId);
  if (!run) throw new Error("Expected saved Search run");
  const identity = {sessionId:run.sessionId,promptId,requestId:`request-${ordinal}`,messageId:`message-${ordinal}`,toolCallId:`call-${ordinal}`,tool,arguments:args};
  return {run,claim,promptId,authority:{mode:"guarded",requestId:identity.requestId,messageId:identity.messageId,toolCallId:identity.toolCallId},
    ordinal,operationId:nativeWorkflowOperationId(run.id,identity),results,initialThoughtIds:[],visible:() => null};
}
function accepted(db: Database, context: GuardedContext, tool: string, args: unknown, effect: NativeWorkflowEffect): void {
  const {run,ordinal,operationId,authority:{requestId,messageId,toolCallId}} = context;
  db.run("INSERT INTO native_workflow_tool_requests(run_id,request_id,results_json,tools_enabled) VALUES (?,?,'[]',1)",[run.id,requestId]);
  const argsJson = protocolJson(args);
  db.run(`INSERT INTO native_workflow_tool_receipts(run_id,request_id,message_id,tool_call_id,ordinal,operation_id,tool,
      arguments_sha256,arguments_json,disposition,content,content_sha256,evidence_json,publication_json)
    VALUES (?,?,?,?,?,?,?,?,?,'accepted',?,?,?,?)`,[run.id,requestId,messageId,toolCallId,ordinal,operationId,tool,nativeWorkflowDigest(argsJson),
    argsJson,effect.content,nativeWorkflowDigest(effect.content),
    effect.evidence ? protocolJson(effect.evidence) : null,effect.publication ? protocolJson(effect.publication) : null]);
}
function witnessed(context: NativeWorkflowActionContext, tool: string, effect: NativeWorkflowEffect): NativeWorkflowActionContext["results"][number] {
  return {tool,evidence:effect.evidence ?? null};
}

test("Search tool args preserve the canonical contracts without exposing authority arguments", () => {
  expect(searchToolRequest("thoughtloom_find_thoughts",find.arguments)).toEqual(find);
  expect(searchToolRequest("thoughtloom_read_thought",{id:"target"})).toEqual(readThought("target"));
  expect(() => searchToolRequest("thoughtloom_read_thought",{id:"target",runId:"other"})).toThrow();
  expect(() => searchToolRequest("thoughtloom_create_thought",{})).toThrow(RunForbiddenError);
  expect(() => searchToolReply({...submission,promptId:"other"})).toThrow();
  expect(() => searchToolReply({...submission,sourceThoughtIds:["target","target"]})).toThrow();
});

test("native Search reads bind the current run and prompt and scope saved conversation to its owner", () => fixture((db,_store,tools,open) => {
  const first = open("first"), second = open("second");
  const conversation: SearchToolReadRequest = {capability:"readSearchConversation",arguments:{beforePosition:null,limit:10}};
  expect(() => tools.read(first.claim,second.promptId,conversation)).toThrow();
  expect(() => tools.read({...first.claim,generation:0},first.promptId,conversation)).toThrow(RunFenceError);
  expect(tools.read(first.claim,first.promptId,conversation)).toMatchObject({type:"search-conversation",messages:[{text:"question for first"}]});
  expect(tools.read(second.claim,second.promptId,conversation)).toMatchObject({type:"search-conversation",messages:[{text:"question for second"}]});
  expect(tools.read(first.claim,first.promptId,readThought("rejected"))).toEqual({type:"thought",thought:null});
  expect(tools.read(first.claim,first.promptId,readThought("target"))).toMatchObject({type:"thought",thought:{id:"target",text:"cobalt target"}});
  expect(db.query("SELECT run_id,ref_id,full_read FROM run_context ORDER BY rowid").all()).toEqual([
    {run_id:first.claim.runId,ref_id:"target",full_read:1},
  ]);
  expect(db.query("SELECT envelope_json,result_json FROM run_steps WHERE prompt_id=?").get(first.promptId)).toEqual({envelope_json:null,result_json:null});
}));

test("typed Search completion requires a same-run full read, same-request delivery witness and terminal proof", () => fixture((db,_store,tools,open) => {
  const first = open("first"), second = open("second");
  expect(tools.read(first.claim,first.promptId,find)).toMatchObject({type:"page",items:[{id:"target"}]});
  expect(() => tools.validateReply(first.claim,first.promptId,submission,delivered)).toThrow(RunForbiddenError);
  tools.read(first.claim,first.promptId,readThought("target"));
  expect(() => tools.validateReply(first.claim,first.promptId,submission,noReads)).toThrow(RunForbiddenError);
  expect(() => tools.validateReply(second.claim,second.promptId,submission,delivered)).toThrow(RunForbiddenError);
  tools.validateReply(first.claim,first.promptId,submission,delivered);
  expect(() => tools.finalizeReply(first.claim,first.promptId,submission,delivered,() => false)).toThrow();
  expect(db.query("SELECT id FROM search_messages WHERE role='assistant'").all()).toEqual([]);
  tools.finalizeReply(first.claim,first.promptId,submission,delivered,() => true);
  expect(() => tools.finalizeReply(first.claim,first.promptId,submission,delivered,() => true)).toThrow(RunFenceError);
  expect(db.query("SELECT session_id,text,disposition,evidence_json FROM search_messages WHERE role='assistant'").all()).toEqual([
    {session_id:first.sessionId,text:submission.reply,disposition:submission.disposition,evidence_json:'["target"]'},
  ]);
  expect(db.query("SELECT state,native_state,envelope_json,result_json FROM run_steps WHERE prompt_id=?").get(first.promptId)).toEqual(
    {state:"completed",native_state:"completed",envelope_json:null,result_json:null});
  expect(db.query("SELECT open_slot FROM search_turns WHERE run_id=?").get(first.claim.runId)).toEqual({open_slot:0});
  expect(db.query("SELECT ref_id FROM search_content_dependencies WHERE message_id IS NOT NULL").all()).toEqual([{ref_id:"target"}]);
}));

test("an uncommitted native read cannot grant a full-read witness, and late rejection fences final publication", () => fixture((db,_store,tools,open) => {
  const {claim,promptId} = open("first");
  expect(() => immediate(db,() => {
    tools.read(claim,promptId,readThought("target"));
    throw new Error("receipt rollback");
  })).toThrow("receipt rollback");
  expect(db.query("SELECT * FROM run_context").all()).toEqual([]);
  tools.read(claim,promptId,readThought("target"));
  tools.validateReply(claim,promptId,submission,delivered);
  db.run("INSERT INTO rejected_thoughts VALUES ('target')");
  let verified = false;
  expect(() => tools.finalizeReply(claim,promptId,submission,delivered,() => { verified = true; return true; })).toThrow(RunFenceError);
  expect(verified).toBe(false);
  expect(db.query("SELECT id FROM search_messages WHERE role='assistant'").all()).toEqual([]);
  expect(db.query("SELECT status,generation FROM runs WHERE id=?").get(claim.runId)).toEqual({status:"interrupted",generation:2});
}));

test("native discovery commits only with its exact accepted receipt and supports multiple real occurrences in one prompt", () => fixture((db,_store,tools,open) => {
  const owner = open("first");
  const prior = ["target","second-target"].map((id,index) => immediate(db,() => {
    const args = {id}, tool = "thoughtloom_read_thought", context = occurrence(db,owner,index,tool,args);
    const effect = tools.invoke(context,tool,args);
    accepted(db,context,tool,args,effect);
    return witnessed(context,tool,effect);
  }));
  const proposal = (thoughtId: string) => ({thoughtId,why:"a reason",evidenceThoughtIds:["target"]});
  const firstProposal = proposal("target");
  const missing = occurrence(db,owner,2,addTool,firstProposal,[]);
  expect(() => immediate(db,() => tools.invoke(missing,addTool,firstProposal))).toThrow(NativeWorkflowRefusal);
  const first = occurrence(db,owner,2,addTool,firstProposal,prior);
  expect(() => immediate(db,() => tools.invoke(first,addTool,firstProposal))).toThrow("FOREIGN KEY");
  expect(() => immediate(db,() => accepted(db,first,addTool,{...firstProposal,why:"different rationale"},tools.invoke(first,addTool,firstProposal))))
    .toThrow("differs from owning occurrence");
  expect(db.query("SELECT * FROM search_discoveries").all()).toEqual([]);
  expect(db.query("SELECT * FROM search_discovery_native_origins").all()).toEqual([]);
  const add = (ordinal: number, thoughtId: string): NativeWorkflowEffect => immediate(db,() => {
    const args = proposal(thoughtId), context = occurrence(db,owner,ordinal,addTool,args,prior);
    const effect = tools.invoke(context,addTool,args);
    accepted(db,context,addTool,args,effect);
    return effect;
  });
  expect(JSON.parse(add(2,"target").content)).toMatchObject({outcome:"added"});
  expect(JSON.parse(add(3,"second-target").content)).toMatchObject({outcome:"added"});
  expect(JSON.parse(add(4,"target").content)).toMatchObject({outcome:"already-active"});
  expect(db.query(`SELECT d.added_prompt_id,d.thought_id,o.operation_id FROM search_discoveries d
    JOIN search_discovery_native_origins o ON o.discovery_id=d.id ORDER BY position`).all()).toEqual([
    {added_prompt_id:owner.promptId,thought_id:"target",operation_id:first.operationId},
    {added_prompt_id:owner.promptId,thought_id:"second-target",operation_id:expect.stringMatching(/^native:/)},
  ]);
  expect(db.query("SELECT count(*) AS n FROM run_steps WHERE run_id=?").get(owner.claim.runId)).toEqual({n:1});
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(() => db.run("DELETE FROM search_discovery_native_origins")).toThrow("requires discovery purge");
  expect(() => db.run("DELETE FROM native_workflow_tool_receipts WHERE operation_id=?",[first.operationId])).toThrow("journal immutable");
  immediate(db,() => {
    db.run("UPDATE search_sessions SET title=NULL,deleted_at='2030-01-02' WHERE id=?",[owner.sessionId]);
    db.run("DELETE FROM search_content_dependencies WHERE session_id=?",[owner.sessionId]);
    db.run("DELETE FROM search_discoveries WHERE session_id=?",[owner.sessionId]);
    expect(db.query("SELECT * FROM search_discovery_native_origins").all()).toEqual([]);
    db.run("DELETE FROM native_workflow_tool_receipts WHERE run_id=?",[owner.claim.runId]);
  });
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}));

test("role adapter stages only accepted read-thought evidence and publishes only its retained submission", () => fixture((db,_store,tools,open) => {
  const owner = open("first");
  const prior = immediate(db,() => {
    const tool = "thoughtloom_read_thought", args = {id:"target"}, context = occurrence(db,owner,0,tool,args);
    const effect = tools.invoke(context,tool,args);
    accepted(db,context,tool,args,effect);
    return witnessed(context,tool,effect);
  });
  const wrong = occurrence(db,owner,1,searchReplyTool,submission,[{...prior,tool:"thoughtloom_find_thoughts"}]);
  expect(() => immediate(db,() => tools.invoke(wrong,searchReplyTool,submission))).toThrow(NativeWorkflowRefusal);
  const context = occurrence(db,owner,1,searchReplyTool,submission,[prior]);
  const staged = immediate(db,() => {
    const effect = tools.invoke(context,searchReplyTool,submission);
    accepted(db,context,searchReplyTool,submission,effect);
    return effect;
  });
  if (!staged.publication) throw new Error("Typed reply was not staged");
  const publicationFor = (payload: NativeWorkflowPublication["payload"]): NativeWorkflowPublication => ({
    ...witnessed(context,searchReplyTool,staged),payload,results:context.results,
    verify: () => db.query(`SELECT 1 FROM native_workflow_tool_receipts
      WHERE run_id=? AND operation_id=? AND disposition='accepted' AND publication_json=?`)
      .get(context.run.id,context.operationId,protocolJson(payload)) !== null,
  });
  const publication = publicationFor({...searchToolReply(staged.publication)});
  const settlement = {...context,outcome:"succeeded" as const,staged:true,publication};
  expect(db.query("SELECT id FROM search_messages WHERE role='assistant'").all()).toEqual([]);
  expect(() => immediate(db,() => tools.settle({...settlement,publication:publicationFor({...publication.payload,reply:"changed"})}))).toThrow();
  expect(immediate(db,() => tools.settle(settlement))).toBe("completed");
  expect(db.query("SELECT text FROM search_messages WHERE role='assistant'").all()).toEqual([{text:submission.reply}]);
}));

test("native discovery migration preserves the existing legacy discovery and dependency rows", () => fixture((db,store,tools,open) => {
  const owner = open("legacy","legacy");
  expect(() => tools.read(owner.claim,owner.promptId,readThought("target"))).toThrow(RunFenceError);
  const request = {capability:"addDiscovery",arguments:{thoughtId:"target",why:"legacy reasoning",evidenceThoughtIds:[]}};
  db.run("INSERT INTO run_context(run_id,kind,ref_id,full_read) VALUES (?,'thought','target',1)",[owner.claim.runId]);
  db.run("UPDATE run_steps SET state='completed',native_state='completed',envelope_json=? WHERE prompt_id=?",
    [protocolJson({version:1,kind:"request",request}),owner.promptId]);
  const publisher = store.searchPublication({id:() => "legacy-discovery",now:() => "2030-01-01T12:01:01.000Z",logger:createLogger("error",() => {})});
  const receipt = publisher.addDiscovery(owner.claim,owner.promptId);
  const records = () => ["search_discoveries","search_content_dependencies"].map(table => db.query(`SELECT rowid,* FROM ${table}`).all());
  const before = records();
  // Rebuild the former one-prompt key without changing the old logical row shape.
  db.exec("CREATE UNIQUE INDEX old_discovery_prompt ON search_discoveries(added_prompt_id)");
  immediate(db,() => migrateSearchNativeDiscovery(db));
  immediate(db,() => migrateSearchNativeDiscovery(db));
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='old_discovery_prompt'").get()).toBeNull();
  expect(records()).toEqual(before);
  expect(publisher.addDiscovery(owner.claim,owner.promptId)).toEqual(receipt);
  expect(() => db.run(`INSERT INTO search_discoveries(id,session_id,thought_id,position,why,evidence_json,added_run_id,added_prompt_id,added_at)
    VALUES ('second-legacy',?,'second-target',1,'second why','[]',?,?,'2030')`,[owner.sessionId,owner.claim.runId,owner.promptId])).toThrow("owning add receipt");
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}));

test("native Search without a verified submission publishes nothing after terminal evidence", () => fixture((db,_store,tools,open) => {
  const owner = open("first"), context = occurrence(db,owner,0,searchReplyTool,submission);
  expect(immediate(db,() => tools.settle({...context,outcome:"succeeded",staged:false,publication:null}))).toBe("failed");
  expect(db.query("SELECT id FROM search_messages WHERE role='assistant'").all()).toEqual([]);
  expect(db.query("SELECT status,cancellation_state FROM runs WHERE id=?").get(owner.claim.runId)).toEqual({status:"failed",cancellation_state:"settled"});
  expect(db.query("SELECT open_slot,outcome_reason FROM search_turns WHERE run_id=?").get(owner.claim.runId)).toEqual({open_slot:0,outcome_reason:"failed"});
}));

test("the native broker replays a lost Search discovery acknowledgement without a second effect", () => fixture((db,_store,tools,open) => {
  const owner = open("first"), run = readRun(db,owner.claim.runId);
  if (!run) throw new Error("Expected Search run");
  const broker = new SqliteNativeWorkflowTools(db,tools,createLogger("error",() => {}));
  const url = "https://fixture.invalid";
  const guard = (runId: string) => { if (runId !== run.id) throw new RunFenceError(); };
  const key = {sessionId:run.sessionId,promptId:owner.promptId};
  const read = {...key,requestId:"read-request",messageId:"read-message",toolCallId:"read-call",
    tool:"thoughtloom_read_thought",arguments:{id:"target"}};
  expect(broker.authorize({...key,requestId:read.requestId,results:[]},url,guard)).toBe(true);
  const content = broker.invoke(read,url,guard);
  if (content === null) throw new Error("Full-read result was not accepted");
  const add = {...key,requestId:"add-request",messageId:"add-message",toolCallId:"add-call",tool:addTool,
    arguments:{thoughtId:"target",why:"owned rationale",evidenceThoughtIds:[]}};
  const sameRequest = {...add,requestId:read.requestId,messageId:read.messageId,toolCallId:"parallel-call"};
  expect(broker.invoke(sameRequest,url,guard)).toBe(protocolJson({ok:false,code:"citation_not_eligible"}));
  const witness = {messageId:read.messageId,toolCallId:read.toolCallId,contentSha256:nativeWorkflowDigest(content)};
  expect(broker.authorize({...key,requestId:add.requestId,results:[witness]},url,guard)).toBe(true);
  const committed = broker.invoke(add,url,guard);
  expect(committed).toContain('"outcome":"added"');
  expect(new SqliteNativeWorkflowTools(db,tools).invoke(add,url,guard)).toBe(committed);
  expect(broker.invoke({...add,arguments:{...add.arguments,why:"changed"}},url,guard)).toBeNull();
  expect(db.query("SELECT count(*) AS n FROM search_discoveries").get()).toEqual({n:1});
  const submit = {...key,requestId:"submit-request",messageId:"submit-message",toolCallId:"submit-call",tool:searchReplyTool,arguments:submission};
  expect(broker.authorize({...key,requestId:submit.requestId,results:[witness]},url,guard)).toBe(true);
  expect(broker.invoke(submit,url,guard)).toContain('"status":"staged"');
  const occurred = [read,sameRequest,add,submit].map(call => ({messageId:call.messageId,toolCallId:call.toolCallId,name:call.tool,state:"completed" as const}));
  const settle = (occurrences: typeof occurred) => broker.settle(owner.claim,run.sessionId,url,owner.promptId,
    {outcome:"succeeded",publicationReady:true,occurrences});
  expect(settle(occurred.slice(0,-1))).toBe("uncertain");
  expect(db.query("SELECT id FROM search_messages WHERE role='assistant'").all()).toEqual([]);
  expect(settle(occurred)).toBe("completed");
  expect(db.query("SELECT text FROM search_messages WHERE role='assistant'").all()).toEqual([{text:submission.reply}]);
}));
