import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { nativeWorkflowAgent, nativeWorkflowDigest, nativeWorkflowModelContext, nativeWorkflowPermissions, NativeWorkflowRefusal,
  type NativeWorkflowActionContext, type NativeWorkflowActions, type NativeWorkflowOccurrence, type NativeWorkflowToolCall } from "../src/domain/native-workflow-tools";
import { RunFenceError, type Claim } from "../src/domain/run";
import { RejectionService } from "../src/domain/rejection";
import { protocolJson } from "../src/domain/run-protocol";
import { createLogger } from "../src/logging";
import { initializeMediaStore, saveMediaSource } from "../src/storage/media-source";
import { admitNativeWorkflowTools, migrateNativeWorkflowTools, sealNativeWorkflowInitialThoughts } from "../src/storage/native-workflow-tools-schema";
import { nativeWorkflowReceiptIdentities, nativeWorkflowReceiptsMatch, SqliteNativeWorkflowTools } from "../src/storage/native-workflow-tools";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { immediate } from "../src/storage/transaction";

const logger = createLogger("error",() => {});
const service = "http://127.0.0.1:44997";
const read = "thoughtloom_read_thought", write = "thoughtloom_development", submit = "thoughtloom_complete_weave";
const now = "2031-01-02T03:04:05.000Z", runId = "owned-tool-run", subject = "owned-subject", candidate = "owned-candidate";
const mediaId = "owned-media-thought", sourceId = "owned-retained-file", filePath = "/owned/store/objects/owned-retained-file";
const key = {sessionId:"ses_owned",promptId:"msg_owned",requestId:"req_first"};
const input = "\uFEFFAn exact owned prompt";
const claim: Claim = {runId,generation:1};
const guard = (id: string) => { if (id !== runId) throw new RunFenceError(); };
const correction = (code: string) => protocolJson({ok:false,code});
const call = (tool: string, toolCallId: string, args: unknown, requestId = key.requestId, messageId = "first-message"): NativeWorkflowToolCall =>
  ({...key,requestId,messageId,toolCallId,tool,arguments:args});
const occurrence = (value: NativeWorkflowToolCall, state: NativeWorkflowOccurrence["state"] = "completed"): NativeWorkflowOccurrence =>
  ({messageId:value.messageId,toolCallId:value.toolCallId,name:value.tool,state});
const witness = ({messageId,toolCallId}: NativeWorkflowToolCall, content: string) => ({messageId,toolCallId,contentSha256:nativeWorkflowDigest(content)});

function fixture(options: {readonly nativeTools?: boolean} = {}) {
  const db = new Database(":memory:");
  try {
    migrate(db,logger);
    migrateNativeWorkflowTools(db);
    db.exec("CREATE TABLE test_effects(ordinal INTEGER PRIMARY KEY, operation_id TEXT NOT NULL); CREATE TABLE test_publications(text TEXT NOT NULL);");
    const store = new SqliteStore(db);
    for (const id of [subject,candidate]) store.saveThought({id,text:`Synthetic ${id}`,title:id,titleAuthor:"user",author:"user",
      kind:"captured-original",createdAt:now,origin:"test",parentId:null,sourceIds:[]});
    initializeMediaStore(db,"native-workflow-owned-store");
    saveMediaSource(db,{requestKey:"owned-file-upload",sha256:new Uint8Array(32),thought:{id:mediaId,title:null,titleAuthor:null,
      text:null,author:"source",kind:"media-original",createdAt:now,origin:"media-import",parentId:null,sourceIds:[],
      mediaSource:{id:sourceId,name:"owned.png",mimeType:"image/png",byteLength:1,fileAuthorship:"unverified",
        clarification:null,clarificationAuthor:null}}});
    const control = {settleUncertain:false,toolPolicy:[read,write,submit],calls:[] as NativeWorkflowActionContext[]};
    const actions: NativeWorkflowActions = {
      tools: () => control.toolPolicy,
      invoke: (context,tool,args) => {
        control.calls.push(context);
        const data = args as {readonly id?: string; readonly mode?: string};
        if (tool === read) {
          if (data.id === mediaId) {
            db.run(`INSERT INTO run_context VALUES (?,'thought',?,1)
              ON CONFLICT(run_id,kind,ref_id) DO UPDATE SET full_read=1`,[runId,mediaId]);
            const content = data.mode === "oversize" ? "x".repeat(1024*1024) : protocolJson({type:"thought",thought:{id:mediaId}});
            return {content,evidence:{thoughtId:mediaId},mediaOriginal:{thoughtId:mediaId,sourceId}};
          }
          return {content:"\uFEFFsynthetic read response",evidence:{thoughtId:data.id}};
        }
        if (tool === write) {
          db.run("INSERT INTO test_effects VALUES (?,?)",[context.ordinal,context.operationId]);
          if (data.mode === "oversize") return {content:"x".repeat(1024*1024)};
          if (data.mode === "media") return {content:"private interim read",evidence:{thoughtId:subject},mediaOriginal:{thoughtId:subject,sourceId:"owned-source"}};
          if (data.mode === "refused") throw new NativeWorkflowRefusal("not_witnessed");
          return {content:protocolJson({ordinal:context.ordinal})};
        }
        if (!context.results.some(result => result.evidence?.thoughtId === candidate)) throw new NativeWorkflowRefusal("not_witnessed");
        return {content:"staged",publication:{version:1,kind:"complete",reply:"owned publication"}};
      },
      settle: context => {
        const status = context.publication ? "completed" : "failed";
        db.run("UPDATE run_steps SET state='completed',native_state='completed' WHERE run_id=?",[runId]);
        if (context.publication) db.run("INSERT INTO test_publications VALUES (?)",[String(context.publication.payload.reply)]);
        db.run("UPDATE runs SET status=?,generation=generation+1,cancellation_state=? WHERE id=?",
          [status,status === "completed" ? "none" : "settled",runId]);
        return control.settleUncertain ? "uncertain" : status;
      },
    };
    immediate(db,() => {
      db.run(`INSERT INTO runs(id,kind,status,session_id,prompt_id,created_at,generation,weave_subject_id,weave_trigger_id)
        VALUES (?,'weave','queued',?,?,?,0,?,'owned-test')`,[runId,key.sessionId,key.promptId,now,subject]);
      admitNativeWorkflowTools(db,runId,control.toolPolicy,options.nativeTools ?? false);
      db.run("UPDATE runs SET generation=1 WHERE id=?",[runId]);
      db.run("UPDATE run_steps SET input=CAST(? AS TEXT) WHERE run_id=?",[new TextEncoder().encode(input),runId]);
      for (const id of [subject,candidate]) db.run("INSERT INTO run_context VALUES (?,'thought',?,1)",[runId,id]);
      // The candidate deliberately exists in the mutable aggregate's full-read index but was not sent initially.
      sealNativeWorkflowInitialThoughts(db,claim,key.promptId,[subject]);
      db.run(`INSERT INTO agent_bindings(run_id,session_id,service_url,directory,model_json,permissions_json,protocol_version)
        VALUES (?,?,?,'/owned/native','{}',?,1)`,[runId,key.sessionId,service,protocolJson(nativeWorkflowPermissions(control.toolPolicy,options.nativeTools ?? false))]);
    });
    const tools = new SqliteNativeWorkflowTools(db,actions,logger);
    const enter = () => {
      tools.acknowledgeProtection(claim);
      immediate(db,() => {
        db.run("UPDATE run_steps SET state='submitting' WHERE run_id=?",[runId]);
        db.run("UPDATE runs SET status='submitting' WHERE id=?",[runId]);
      });
    };
    const authorize = (requestId = key.requestId, results: readonly ReturnType<typeof witness>[] = []) =>
      tools.authorize({...key,requestId,results},service,guard);
    return {db,tools,control,enter,authorize,invoke:(value: NativeWorkflowToolCall,raw?: Uint8Array) => tools.invoke(value,service,guard,raw)};
  } catch (error) { db.close(); throw error; }
}

test("leases bind the exact dispatch, opaque request, occurrence, digest, and admitted role", () => {
  const f = fixture({nativeTools:true});
  try {
    expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"prepared"});
    expect(f.tools.dispatch(key.sessionId,"http://wrong-service",guard)).toEqual({state:"inactive"});
    expect(f.tools.dispatch("not-owned",service,guard)).toEqual({state:"unbound"});
    expect(f.authorize()).toBe(false);
    expect(() => f.db.run("UPDATE run_steps SET state='submitting' WHERE run_id=?",[runId])).toThrow("requires protection");
    f.enter();
    expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"active",promptId:key.promptId,
      inputSha256:nativeWorkflowDigest(input),agent:"thoughtloom-weaver",tools:[submit,write,read],nativeTools:true});
    const get = call(read,"read",{id:candidate}), put = call(write,"write",{a:1,z:2});
    expect(f.invoke(get)).toBeNull();
    expect(f.authorize()).toBe(true);
    expect(f.invoke({...get,promptId:"msg_wrong"})).toBeNull();
    expect(f.invoke({...get,tool:"thoughtloom_submit_report"})).toBeNull();
    const result = f.invoke(get);
    expect(result).toBe("\uFEFFsynthetic read response");
    if (result === null) throw new Error("Missing owned synthetic result");
    expect(f.invoke(get)).toBe(result);
    expect(f.invoke({...get,arguments:{id:subject}})).toBeNull();
    expect(f.invoke(put)).toBe('{"ordinal":1}');
    expect(f.invoke({...put,arguments:{z:2,a:1}})).toBe('{"ordinal":1}');
    expect(f.control.calls).toHaveLength(2);
    expect(f.control.calls[0]?.initialThoughtIds).toEqual([subject]);
    expect(f.control.calls[0]?.claim).toEqual(claim);
    const exact = witness(get,result);
    expect(f.authorize(key.requestId,[exact])).toBe(false);
    expect(f.authorize("req_next",[{...exact,contentSha256:nativeWorkflowDigest(result.slice(1))}])).toBe(false);
    expect(f.authorize("req_next",[exact])).toBe(true);
    expect(f.authorize("req_next",[])).toBe(false);
    expect(f.invoke({...put,requestId:"req_next",toolCallId:"another-call"})).toBeNull();
    f.control.toolPolicy = [read];
    expect(f.invoke(get)).toBeNull();
    expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"inactive"});
    expect(f.db.query("SELECT COUNT(*) AS n FROM test_effects").get()).toEqual({n:1});
  } finally { f.db.close(); }
});

test("refusal, oversized result and unresolved media roll back provisional effects but retain exact corrections", () => {
  const f = fixture();
  try {
    f.enter();
    expect(f.authorize()).toBe(true);
    for (const [mode,code] of [["refused","not_witnessed"],["oversize","result_too_large"],["media","original_unavailable"]]) {
      const item = call(write,mode ?? "",{mode});
      expect(f.invoke(item)).toBe(correction(code ?? ""));
      expect(f.invoke(item)).toBe(correction(code ?? ""));
    }
    const malformed = call(write,"malformed",{value:Infinity});
    expect(f.invoke(malformed)).toBeNull();
    const raw = new TextEncoder().encode("raw-instance-one");
    expect(f.invoke(malformed,raw)).toBe(correction("invalid_arguments"));
    expect(f.invoke(malformed,new TextEncoder().encode("raw-instance-two"))).toBeNull();
    expect(f.invoke(malformed,raw)).toBe(correction("invalid_arguments"));
    expect(f.invoke(call(write,"success",{}))).toBe('{"ordinal":4}');
    expect(f.control.calls.map(context => context.ordinal)).toEqual([0,1,2,4]);
    expect(f.db.query("SELECT ordinal FROM test_effects").all()).toEqual([{ordinal:4}]);
    expect(f.db.query(`SELECT disposition,evidence_json FROM native_workflow_tool_receipts ORDER BY ordinal LIMIT 4`).all())
      .toEqual(Array.from({length:4},() => ({disposition:"refused-no-effect",evidence_json:null})));
  } finally { f.db.close(); }
});

test("media path resolution runs outside SQL and commits only once to the exact scoped receipt", async () => {
  const f = fixture({nativeTools:true});
  let resolves = 0;
  const resolve = async (owner: string, source: string) => {
    resolves++;
    expect(owner).toBe(runId);
    expect(source).toBe(sourceId);
    expect(f.db.inTransaction).toBe(false);
    expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:0});
    expect(nativeWorkflowReceiptIdentities(f.db,runId)).toEqual([]);
    return filePath;
  };
  try {
    f.enter();
    const get = call(read,"media",{id:mediaId});
    expect(await f.tools.invokeWithMedia(get,service,guard,resolve)).toBeNull();
    expect(resolves).toBe(0);
    expect(f.authorize()).toBe(true);
    const response = await f.tools.invokeWithMedia(get,service,guard,resolve);
    expect(JSON.parse(response ?? "")).toEqual({type:"thought",thought:{id:mediaId},originals:[{thoughtId:mediaId,path:filePath}]});
    expect(await f.tools.invokeWithMedia(get,service,guard,resolve)).toBe(response);
    expect(resolves).toBe(1);
    expect(await f.tools.invokeWithMedia({...get,arguments:{id:candidate}},service,guard,resolve)).toBeNull();
    expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:1});
    expect(f.db.query("SELECT content_sha256 FROM native_workflow_tool_receipts").get())
      .toEqual({content_sha256:nativeWorkflowDigest(response ?? "")});
  } finally { f.db.close(); }
});

test("media handoff refuses an untrusted path, oversized provisional content, and any run without operator access", async () => {
  for (const outcome of ["unsafe-path","oversize","operator-denied"]) {
    const f = fixture({nativeTools:outcome !== "operator-denied"});
    try {
      f.enter();
      expect(f.authorize()).toBe(true);
      let resolves = 0;
      const get = call(read,"media",{id:mediaId,mode:outcome});
      const response = await f.tools.invokeWithMedia(get,service,guard,async () => {
        resolves++;
        expect(f.db.inTransaction).toBe(false);
        return "/proc/self/fd/17";
      });
      expect(response).toBe(correction(outcome === "oversize" ? "result_too_large" : "original_unavailable"));
      expect(resolves).toBe(outcome === "unsafe-path" ? 1 : 0);
      expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId))
        .toEqual(outcome === "unsafe-path" ? {full_read:0} : null);
      expect(f.db.query("SELECT disposition,evidence_json FROM native_workflow_tool_receipts").get())
        .toEqual({disposition:"refused-no-effect",evidence_json:null});
    } finally { f.db.close(); }
  }
});

test("reject then restore during retained-file lookup permanently fences the exposed run", async () => {
  const f = fixture({nativeTools:true}), held = Promise.withResolvers<string>();
  let pending: Promise<string | null> | undefined;
  try {
    f.enter();
    expect(f.authorize()).toBe(true);
    const get = call(read,"media",{id:mediaId});
    expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toBeNull();
    let entered = false;
    pending = f.tools.invokeWithMedia(get,service,guard,async () => {
      entered = true;
      return held.promise;
    });
    expect(entered).toBe(true);
    expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:0});
    expect(nativeWorkflowReceiptIdentities(f.db,runId)).toEqual([]);
    const rejection = new RejectionService(new SqliteRejectionRepository(f.db,logger));
    rejection.rejectThought("user",mediaId);
    rejection.restoreThought("user",mediaId);
    expect(f.db.query("SELECT 1 FROM rejected_thoughts WHERE thought_id=?").get(mediaId)).toBeNull();
    expect(f.db.query("SELECT status,generation,cancellation_state FROM runs WHERE id=?").get(runId))
      .toEqual({status:"interrupted",generation:claim.generation+1,cancellation_state:"pending"});
    held.resolve(filePath);
    expect(await pending).toBeNull();
    expect(f.db.query("SELECT content,evidence_json,disposition FROM native_workflow_tool_receipts").get())
      .toEqual({content:null,evidence_json:null,disposition:"refused-no-effect"});
    expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:0});
    expect(nativeWorkflowReceiptsMatch(f.db,runId,[occurrence(get,"error")],true)).toBe(true);
  } finally {
    held.resolve(filePath);
    await pending?.catch(() => {});
    f.db.close();
  }
});

test("a held retained-file lookup cannot commit after Stop or across a newer execution claim", async () => {
  for (const fence of ["stop","new-claim"]) {
    const f = fixture({nativeTools:true}), held = Promise.withResolvers<string>();
    let pending: Promise<string | null> | undefined;
    try {
      f.enter();
      expect(f.authorize()).toBe(true);
      pending = f.tools.invokeWithMedia(call(read,"media",{id:mediaId}),service,guard,() => held.promise);
      expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:0});
      if (fence === "stop") f.db.run("UPDATE runs SET status='interrupted',generation=generation+1,cancellation_state='pending' WHERE id=?",[runId]);
      else f.db.run("UPDATE runs SET generation=generation+1 WHERE id=?",[runId]);
      held.resolve(filePath);
      const refusal = fence === "stop" ? null : correction("original_unavailable");
      expect(await pending).toBe(refusal);
      expect(f.db.query("SELECT content,evidence_json,disposition FROM native_workflow_tool_receipts").get())
        .toEqual({content:refusal,evidence_json:null,disposition:"refused-no-effect"});
      expect(f.db.query("SELECT full_read FROM run_context WHERE ref_id=?").get(mediaId)).toEqual({full_read:0});
    } finally {
      held.resolve(filePath);
      await pending?.catch(() => {});
      f.db.close();
    }
  }
});

test("publication waits for matching native terminal proof and commits typed settlement or rolls it all back", () => {
  const f = fixture({nativeTools:true});
  try {
    f.enter();
    expect(f.authorize()).toBe(true);
    const get = call(read,"read",{id:candidate}), early = call(submit,"early",{}), late = call(write,"late",{});
    const result = f.invoke(get);
    if (result === null) throw new Error("Missing owned synthetic result");
    expect(f.invoke(early)).toBe(correction("not_witnessed"));
    const post = call(submit,"final",{},"req_next","second-message");
    expect(f.authorize(post.requestId,[witness(get,result)])).toBe(true);
    expect(f.invoke(post)).toBe("staged");
    expect(f.invoke(post)).toBe("staged");
    expect(f.invoke(late)).toBe(correction("publication_already_staged"));
    expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"active",promptId:key.promptId,
      inputSha256:nativeWorkflowDigest(input),agent:"thoughtloom-weaver",tools:[],nativeTools:true});
    expect(f.authorize(post.requestId,[witness(get,result)])).toBe(false);
    expect(f.authorize("req_farewell",[witness(post,"staged")])).toBe(true);
    expect(f.invoke(call(read,"new",{},"req_farewell","last"))).toBeNull();
    expect(f.db.query("SELECT * FROM test_publications").all()).toEqual([]);
    expect(() => f.db.run(`UPDATE run_steps SET state='completed',native_state='completed',envelope_json='{}' WHERE run_id=?`,[runId]))
      .toThrow("does not use assistant envelopes");
    const observed = [get,early,post,late].map(item => occurrence(item));
    const settle = (occurrences: readonly NativeWorkflowOccurrence[]) =>
      f.tools.settle(claim,key.sessionId,service,key.promptId,{outcome:"succeeded",publicationReady:true,occurrences});
    expect(settle(observed.slice(0,-1))).toBe("uncertain");
    expect(settle([...observed,occurrence(late)])).toBe("uncertain");
    f.control.settleUncertain = true;
    expect(settle(observed)).toBe("uncertain");
    expect(f.db.query("SELECT state,envelope_json FROM run_steps").get()).toEqual({state:"submitting",envelope_json:null});
    expect(f.db.query("SELECT * FROM test_publications").all()).toEqual([]);
    f.control.settleUncertain = false;
    expect(settle(observed)).toBe("completed");
    expect(f.db.query("SELECT * FROM test_publications").all()).toEqual([{text:"owned publication"}]);
    expect(f.invoke(post)).toBeNull();
    expect(() => settle(observed)).toThrow(RunFenceError);
  } finally { f.db.close(); }
});

test("pending Stop retains only cleanup evidence for a late leased occurrence", () => {
  const f = fixture();
  try {
    f.enter();
    expect(f.authorize()).toBe(true);
    const get = call(read,"read",{id:candidate}), late = call(write,"late",{});
    expect(f.invoke(get)).not.toBeNull();
    f.db.run("UPDATE runs SET status='interrupted',generation=generation+1,cancellation_state='pending' WHERE id=?",[runId]);
    const observed = [occurrence(get),occurrence(late,"error")];
    expect(nativeWorkflowReceiptsMatch(f.db,runId,observed,true)).toBe(false);
    expect(f.invoke(get)).toBeNull();
    expect(f.invoke(late)).toBeNull();
    expect(nativeWorkflowReceiptsMatch(f.db,runId,observed,true)).toBe(true);
    expect(nativeWorkflowReceiptsMatch(f.db,runId,[occurrence(get),occurrence(late,"not-executed")],true)).toBe(false);
    expect(nativeWorkflowReceiptIdentities(f.db,runId)).toEqual([get,late].map(({messageId,toolCallId,tool}) => ({messageId,toolCallId,tool})));
    expect(f.db.query("SELECT content,disposition FROM native_workflow_tool_receipts WHERE tool_call_id='late'").get())
      .toEqual({content:null,disposition:"refused-no-effect"});
    expect(f.authorize("req_after_stop")).toBe(false);
  } finally { f.db.close(); }
});

test("rejecting an exposed thought denies old replay and new context even when there is an intact receipt", () => {
  const f = fixture();
  try {
    f.enter();
    expect(f.authorize()).toBe(true);
    const get = call(read,"read",{id:candidate}), content = f.invoke(get);
    if (content === null) throw new Error("Missing owned synthetic result");
    new RejectionService(new SqliteRejectionRepository(f.db,logger)).rejectThought("user",candidate);
    expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"inactive"});
    expect(f.invoke(get)).toBeNull();
    expect(f.authorize("req_after_rejection",[witness(get,content)])).toBe(false);
    expect(f.db.query("SELECT status,cancellation_state FROM runs WHERE id=?").get(runId))
      .toEqual({status:"interrupted",cancellation_state:"pending"});
    expect(nativeWorkflowReceiptIdentities(f.db,runId)).toHaveLength(1);
  } finally { f.db.close(); }
});

test("positive native terminal without a completed stage fails locally without publishing or reprompting", () => {
  for (const state of ["missing","error","unready"]) {
    const f = fixture();
    try {
      f.enter();
      expect(f.authorize()).toBe(true);
      const get = call(read,"read",{id:candidate}), result = f.invoke(get);
      if (result === null) throw new Error("Missing owned synthetic result");
      const observed = [occurrence(get)];
      if (state !== "missing") {
        const post = call(submit,"final",{},"req_next","second-message");
        expect(f.authorize(post.requestId,[witness(get,result)])).toBe(true);
        expect(f.invoke(post)).toBe("staged");
        observed.push(occurrence(post,state === "error" ? "error" : "completed"));
      }
      expect(f.tools.settle(claim,key.sessionId,service,key.promptId,
        {outcome:"succeeded",publicationReady:state !== "unready",occurrences:observed})).toBe("failed");
      expect(f.db.query("SELECT status,cancellation_state FROM runs WHERE id=?").get(runId))
        .toEqual({status:"failed",cancellation_state:"settled"});
      expect(f.db.query("SELECT position,prompt_id,state,envelope_json,result_json FROM run_steps").all())
        .toEqual([{position:0,prompt_id:key.promptId,state:"completed",envelope_json:null,result_json:null}]);
      expect(f.db.query("SELECT * FROM test_publications").all()).toEqual([]);
    } finally { f.db.close(); }
  }
});

test("restored history and Stop local tracking deny callback effects and new cleanup receipts", () => {
  for (const fence of ["restore","local"]) {
    const f = fixture();
    try {
      f.enter();
      expect(f.authorize()).toBe(true);
      const get = call(read,"read",{id:candidate}), late = call(write,"late",{});
      expect(f.invoke(get)).not.toBeNull();
      if (fence === "restore") f.db.run(`INSERT INTO restore_fences VALUES ('run',?,?,?,'{}')`,[runId,"a".repeat(64),now]);
      else f.db.run(`INSERT INTO local_work_stops VALUES ('run',?,'request','{}',?,?,NULL)`,[runId,now,runId]);
      expect(f.tools.dispatch(key.sessionId,service,guard)).toEqual({state:"inactive"});
      expect(f.invoke(get)).toBeNull();
      expect(f.invoke(late)).toBeNull();
      expect(nativeWorkflowReceiptIdentities(f.db,runId)).toHaveLength(1);
      expect(() => f.tools.settle(claim,key.sessionId,service,key.promptId,
        {outcome:"failed",publicationReady:true,occurrences:[occurrence(get)]})).toThrow(RunFenceError);
    } finally { f.db.close(); }
  }
});

test("wire witnesses reject duplicate occurrences and restricted policies do not grant operator tools", () => {
  const item = witness(call(read,"read",{}),"result");
  expect(() => nativeWorkflowModelContext({...key,results:[item,item]})).toThrow("Duplicate callback result");
  expect(nativeWorkflowPermissions([read],false)).toEqual([
    {action:"*",resource:"*",effect:"deny"},{action:read,resource:"*",effect:"allow"},
  ]);
  expect(nativeWorkflowAgent({kind:"evolve",inputThoughtId:null})).toBe("thoughtloom-ideas");
  expect(nativeWorkflowAgent({kind:"evolve",inputThoughtId:subject})).toBe("thoughtloom-evolve");
  expect(nativeWorkflowAgent({kind:"export",inputThoughtId:null})).toBeNull();
});
