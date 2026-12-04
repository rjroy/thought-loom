import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { RunWorker } from "../src/agent/worker";
import { createContextualToolsRoute } from "../src/daemon/contextual-tools-route";
import { RejectionService } from "../src/domain/rejection";
import { TitleService } from "../src/domain/title";
import { createLogger } from "../src/logging";
import { SqliteAgentRuns } from "../src/storage/agent";
import { SqliteContextualExportAuthority } from "../src/storage/contextual-export-authority";
import { ContextualExportReads } from "../src/storage/contextual-export-read";
import { initializeContextualSchema } from "../src/storage/contextual-schema";
import { ExecutionOwnerLease } from "../src/storage/execution-owner";
import { SqliteLocalWorkStops } from "../src/storage/local-work-stop";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { SqliteTitleRepository } from "../src/storage/title";

const logger = createLogger("error", () => {});
const token = "owned-private-bridge-token";
const root = "owned-root";
const runId = "owned-run";
const invocation = {rootSessionId:root,assistantMessageId:"owned-assistant",toolCallId:"owned-call",
  capability:"readThought",arguments:{id:"visible"}};
const sources = {id:() => "unused-id",now:() => "2030-01-02T00:00:00.000Z",logger};

async function open(path: string) {
  const lease = await ExecutionOwnerLease.acquire(path,logger);
  const db = new Database(path);
  try {
    migrate(db,logger);
    lease.register(db);
    initializeContextualSchema(db,lease);
    const authority = new SqliteContextualExportAuthority(db,lease,logger);
    const rejection = new RejectionService(new SqliteRejectionRepository(db,logger));
    const titles = new TitleService(new SqliteTitleRepository(db,undefined,logger));
    const worker = new RunWorker({db,...sources,executionOwner:lease});
    const app = new Hono();
    app.route("/",createContextualToolsRoute({credential:token,
      reads:new ContextualExportReads(db,authority,logger,worker.allowsContextualCallback.bind(worker)),logger}));
    const invoke = (body: unknown = invocation) => app.request("/internal/contextual-tools/invoke",{
      method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify(body),
    });
    const knowledge = () => ["thoughts","thought_titles","thought_sources","thought_source_seals","connections","connection_sources",
      "responses","response_thoughts","response_seals","rejected_thoughts","rejected_connections"]
      .map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const noLegacy = () => {
      expect(db.query("SELECT * FROM run_steps WHERE run_id=?").all(runId)).toEqual([]);
      expect(db.query("SELECT * FROM run_context WHERE run_id=? AND full_read=1").all(runId)).toEqual([]);
    };
    let closed = false;
    return {db,lease,authority,rejection,titles,worker,store:new SqliteStore(db),invoke,knowledge,noLegacy,
      close() { if (!closed) { db.close(); lease.release(); closed = true; } }};
  } catch (error) { db.close(); lease.release(); throw error; }
}

async function fixture(action: (f: Awaited<ReturnType<typeof open>>, path: string) => Promise<void>) {
  const dir = mkdtempSync(join("/tmp/opencode","contextual-authority-"));
  const path = join(dir,"owned.sqlite");
  try {
    const f = await open(path);
    try {
      for (const [id,text] of [["visible","synthetic eligible thought"],["other","synthetic other thought"]] as const) {
        f.store.saveThought({id,text,title:null,titleAuthor:null,author:"user",kind:"captured-original",
          createdAt:"2030-01-01T00:00:00.000Z",origin:"fixture",parentId:null,sourceIds:[]});
      }
      await action(f,path);
    } finally { f.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

function prepare(f: Awaited<ReturnType<typeof open>>) {
  return f.authority.prepareAdmission({runId,rootSessionId:root,inputId:"owned-input",
    input:"synthetic frozen input",createdAt:"2030-01-01T00:00:00.000Z",intent:{request:"synthetic export"}});
}

test("search response exposure durably fences after an unselected owner is rejected and restored", async () => fixture(async f => {
  f.store.saveResponse({id:"shared-search-response",text:"zephyrcobalt shared synthetic response",role:"addendum",
    state:"complete",thoughtIds:["visible","other"]});
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  const request = {...invocation,capability:"search",arguments:{query:"zephyrcobalt"}};
  const before = f.knowledge();
  const initial = await f.invoke(request);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({type:"search",candidates:[
    expect.objectContaining({kind:"response",id:"shared-search-response",thoughtId:"other",snippet:"zephyrcobalt shared synthetic response"}),
  ]});
  expect(f.knowledge()).toEqual(before);
  f.rejection.rejectThought("user","visible");
  f.rejection.restoreThought("user","visible");
  const restored = f.knowledge();
  const replay = await f.invoke(request);
  const fresh = await f.invoke({...request,toolCallId:"search-after-restore"});
  expect([replay.status,fresh.status]).toEqual([409,409]);
  expect(await replay.text()).not.toContain("zephyrcobalt shared synthetic response");
  expect(await fresh.text()).not.toContain("zephyrcobalt shared synthetic response");
  expect(f.knowledge()).toEqual(restored);
  f.noLegacy();
}));

test("connection rejection and restoration durably fence the original grant across reopen", async () => fixture(async (f,path) => {
  f.store.saveConnection({id:"owned-connection",fromId:"visible",toId:"other",category:"related",
    proposedBy:"ai",explanation:"synthetic connection",sourceIds:[]});
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  const request = {...invocation,capability:"readConnection",arguments:{id:"owned-connection"}};
  const before = f.knowledge();
  const initial = await f.invoke(request);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({type:"connection-read",connection:{id:"owned-connection",explanation:"synthetic connection"}});
  expect(f.knowledge()).toEqual(before);
  f.rejection.rejectConnection("user","owned-connection");
  f.rejection.restoreConnection("user","owned-connection");
  const restored = f.knowledge();
  const replay = await f.invoke(request);
  const fresh = await f.invoke({...request,toolCallId:"connection-after-restore"});
  expect([replay.status,fresh.status]).toEqual([409,409]);
  expect(await replay.text()).not.toContain("synthetic connection");
  expect(await fresh.text()).not.toContain("synthetic connection");
  expect(f.knowledge()).toEqual(restored);
  f.noLegacy();
  f.close();
  const reopened = await open(path);
  try {
    expect(() => reopened.authority.reconcileAdmission({...identity,source:"history"})).toThrow();
    expect((await reopened.invoke(request)).status).toBe(409);
    expect((await reopened.invoke({...request,toolCallId:"connection-after-reopen"})).status).toBe(409);
    expect(reopened.knowledge()).toEqual(restored);
    reopened.noLegacy();
  } finally { reopened.close(); }
}));

test("prepared admission and retained read reconcile across a replacement lease without resend", async () => fixture(async (f,path) => {
  f.titles.setUser("user","visible","Original title");
  const identity = prepare(f);
  expect(f.authority.lookupAdmission(runId)).toEqual(identity);
  expect((await f.invoke()).status).toBe(409);
  expect(() => f.authority.confirmAdmission({...identity,inputId:"wrong-input",source:"native-ack"})).toThrow();
  expect((await f.invoke()).status).toBe(409);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  const initial = await f.invoke();
  expect(initial.status).toBe(200);
  const retained = await initial.json();
  expect(retained).toMatchObject({type:"thought",thought:{id:"visible",title:"Original title"}});
  f.titles.setUser("user","visible","Current title");
  // Treat the first response as a lost acknowledgement and retry its exact occurrence.
  const replay = await f.invoke();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(retained);
  f.noLegacy();
  f.close();
  const reopened = await open(path);
  try {
    expect(reopened.authority.lookupAdmission(runId)).toEqual(identity);
    expect((await reopened.invoke()).status).toBe(409);
    expect(() => reopened.authority.reconcileAdmission({...identity,rootSessionId:"wrong-root",source:"history"})).toThrow();
    expect((await reopened.invoke()).status).toBe(409);
    reopened.authority.reconcileAdmission({...identity,source:"inbox"});
    const recovered = await reopened.invoke();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual(retained);
    expect((await reopened.invoke({...invocation,arguments:{id:"other"}})).status).toBe(409);
    expect(reopened.db.query("SELECT COUNT(*) AS n FROM contextual_read_receipts WHERE run_id=?").get(runId)).toEqual({n:1});
    const current = await reopened.invoke({...invocation,toolCallId:"new-call"});
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({type:"thought",thought:{id:"visible",title:"Current title"}});
    reopened.noLegacy();
  } finally { reopened.close(); }
}));

test("contextual callback cannot disclose when the worker gate is omitted", async () => fixture(async f => {
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  let reads: ContextualExportReads | undefined;
  try {
    // Exercise the runtime boundary even once the constructor requires the gate in its type.
    reads = Reflect.construct(ContextualExportReads,[f.db,f.authority,logger]) as ContextualExportReads;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw error;
    expect(error.message).toMatch(/gate|callback/i);
    expect(f.db.query("SELECT * FROM contextual_read_receipts WHERE run_id=?").all(runId)).toEqual([]);
    return;
  }
  const app = new Hono();
  app.route("/",createContextualToolsRoute({credential:token,reads,logger}));
  const response = await app.request("/internal/contextual-tools/invoke",{method:"POST",
    headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify(invocation)});
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("synthetic eligible thought");
  expect(f.db.query("SELECT * FROM contextual_read_receipts WHERE run_id=?").all(runId)).toEqual([]);
  f.noLegacy();
}));

test("contextual callback is fenced while the real local-stop lane holds its commit", async () => fixture(async f => {
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  const initial = await f.invoke();
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({type:"thought",thought:{id:"visible"}});
  const stops = new SqliteLocalWorkStops(f.db,sources);
  const target = {type:"run",id:runId} as const;
  const snapshot = stops.snapshot(target);
  if (!snapshot) throw new Error("Expected local-stop identity");
  const plan = stops.prepare(target,"held-local-stop",snapshot.identity);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const closing = f.worker.stopLocalTracking(runId,() => {
    entered.resolve();
    return release.promise.then(() => plan.commit());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([entered.promise,new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new Error("Owned local-stop commit not reached")),2000);
    })]);
    expect(f.worker.allowsContextualCallback(runId)).toBe(false);
    expect(f.db.query("SELECT * FROM local_work_stops WHERE run_id=?").all(runId)).toEqual([]);
    const before = f.db.query("SELECT COUNT(*) AS n FROM contextual_read_receipts WHERE run_id=?").get(runId);
    const response = await f.invoke({...invocation,toolCallId:"during-local-stop"});
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("synthetic eligible thought");
    expect(f.db.query("SELECT COUNT(*) AS n FROM contextual_read_receipts WHERE run_id=?").get(runId)).toEqual(before);
    expect(f.db.query("SELECT * FROM local_work_stops WHERE run_id=?").all(runId)).toEqual([]);
    f.noLegacy();
  } finally {
    if (timer) clearTimeout(timer);
    release.resolve();
    await closing;
  }
}));

test("ordinary Export Stop fences contextual callbacks without inventing a legacy step or settlement", async () => fixture(async (f,path) => {
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  expect((await f.invoke()).status).toBe(200);
  f.noLegacy();
  const knowledge = f.knowledge();
  const agents = new SqliteAgentRuns(f.db,sources);
  expect(agents.stop(runId)).toMatchObject({id:runId,kind:"export",status:"interrupted"});
  expect((await f.invoke()).status).toBe(409);
  expect((await f.invoke({...invocation,toolCallId:"after-stop"})).status).toBe(409);
  expect(f.db.query<{cancellation:string},[string]>("SELECT cancellation_state AS cancellation FROM runs WHERE id=?").get(runId)?.cancellation).not.toBe("settled");
  expect(f.knowledge()).toEqual(knowledge);
  f.noLegacy();
  f.close();
  const reopened = await open(path);
  try {
    expect(() => reopened.authority.reconcileAdmission({...identity,source:"history"})).toThrow();
    expect((await reopened.invoke()).status).toBe(409);
    expect((await reopened.invoke({...invocation,toolCallId:"after-stop-reopen"})).status).toBe(409);
    expect(reopened.db.query<{cancellation:string},[string]>("SELECT cancellation_state AS cancellation FROM runs WHERE id=?").get(runId)?.cancellation).not.toBe("settled");
    expect(reopened.knowledge()).toEqual(knowledge);
    reopened.noLegacy();
  } finally { reopened.close(); }
}));

test("real local Stop commits one receipt and fences contextual callbacks across reopen", async () => fixture(async (f,path) => {
  const identity = prepare(f);
  f.authority.confirmAdmission({...identity,source:"native-ack"});
  expect((await f.invoke()).status).toBe(200);
  const knowledge = f.knowledge();
  const stops = new SqliteLocalWorkStops(f.db,sources);
  const target = {type:"run",id:runId} as const;
  const snapshot = stops.snapshot(target);
  expect(snapshot).toMatchObject({eligible:true,identity:{type:"run",id:runId,kind:"export"}});
  if (!snapshot) throw new Error("Expected owned local-stop identity");
  const stopped = stops.prepare(target,"owned-local-stop",snapshot.identity).commit();
  expect(stopped).toMatchObject({replayed:false,receipt:{target,requestKey:"owned-local-stop",
    identity:snapshot.identity,state:"local-tracking-stopped",remoteState:"unknown"}});
  expect(stops.prepare(target,"owned-local-stop",snapshot.identity).commit()).toEqual({receipt:stopped.receipt,replayed:true});
  expect((await f.invoke()).status).toBe(409);
  expect((await f.invoke({...invocation,toolCallId:"after-local-stop"})).status).toBe(409);
  expect(f.db.query<{cancellation:string},[string]>("SELECT cancellation_state AS cancellation FROM runs WHERE id=?").get(runId)?.cancellation).not.toBe("settled");
  expect(f.knowledge()).toEqual(knowledge);
  f.noLegacy();
  f.close();
  const reopened = await open(path);
  try {
    const recoveredStops = new SqliteLocalWorkStops(reopened.db,sources);
    expect(recoveredStops.prepare(target,"owned-local-stop",snapshot.identity).commit()).toEqual({receipt:stopped.receipt,replayed:true});
    expect(() => reopened.authority.reconcileAdmission({...identity,source:"history"})).toThrow();
    expect((await reopened.invoke()).status).toBe(409);
    expect((await reopened.invoke({...invocation,toolCallId:"after-local-stop-reopen"})).status).toBe(409);
    expect(reopened.db.query<{cancellation:string},[string]>("SELECT cancellation_state AS cancellation FROM runs WHERE id=?").get(runId)?.cancellation).not.toBe("settled");
    expect(reopened.knowledge()).toEqual(knowledge);
    reopened.noLegacy();
  } finally { reopened.close(); }
}));
