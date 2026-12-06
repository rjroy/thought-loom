import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import { AgentSessionMissingError } from "../src/agent/errors";
import type { NativeSession, PublicClient } from "../src/agent/opencode-adapter";
import { RunWorker } from "../src/agent/worker";
import { RunAdmissionService, type RunRecord } from "../src/domain/run";
import { createLogger } from "../src/logging";
import { SqliteAgenticExports } from "../src/storage/agentic-export";
import { SqliteEvolveSessions } from "../src/storage/evolve-sessions";
import { initializeMediaStore, saveMediaSource } from "../src/storage/media-source";
import { SqliteRunOperations } from "../src/storage/run-operations";
import { SqliteRunProtocolRepository } from "../src/storage/run-protocol";
import { readRun } from "../src/storage/run-record";
import { SqliteRunRepository } from "../src/storage/run";
import { migrate, SqliteStore } from "../src/storage/sqlite";

const url = "http://127.0.0.1:44998", subject = "native-owned-text", original = "native-owned-image", source = "native-owned-file";
const path = "/owned/store/objects/native-owned-file", logger = createLogger("error",() => {});
function sources() {
  let seq = 0;
  return {id:() => `owned-${++seq}`,sessionId:() => `ses_owned_${++seq}`,promptId:() => `msg_owned_${++seq}`,
    now:() => "2031-01-02T03:04:05.000Z",logger};
}
function load(db: Database, runId: string | null): RunRecord {
  const run = runId === null ? null : readRun(db,runId);
  if (run === null) throw new Error("Expected an admitted test workflow");
  return run;
}
function fixtureClient() {
  const sessions = new Map<string,NativeSession>(), submitted = new Map<string,{input:string;sessionId:string}>(), protectedIds = new Set<string>();
  const client: PublicClient = {
    serverInfo:async () => ({version:"owned-semantic-client"}),
    sessionCreate:async ({id,...fields}) => {
      const session: NativeSession = {id,...fields};
      sessions.set(id,session);
      return session;
    },
    sessionGet:async ({sessionID}) => {
      const session = sessions.get(sessionID);
      if (!session) throw new AgentSessionMissingError();
      return session;
    },
    protectExportSession:async ({sessionID}) => { protectedIds.add(sessionID); },
    instructionList:async () => [],
    instructionPut:async () => {},
    instructionRemove:async () => {},
    prompt:async ({sessionID,id,text}) => {
      expect(protectedIds.has(sessionID)).toBe(true);
      expect(submitted.has(id)).toBe(false);
      submitted.set(id,{input:text,sessionId:sessionID});
      return {id,sessionID,type:"user",payload:{text},delivery:"queue",time:{created:1}};
    },
    history:async () => ({data:[],cursor:{}}),
    inbox:async () => [],
    active:async () => ({}),
    cancelInbox:async () => {},
    interrupt:async () => ({interrupted:false}),
  };
  return {client,submitted,sessions};
}

test("every managed role submits the persisted native-tool prompt, never an assistant-envelope contract", async () => {
  const db = new Database(":memory:"), ids = sources(), fake = fixtureClient(), paths: string[] = [];
  migrate(db,logger);
  const worker = new ConfiguredRunWorker({db,...ids,config:{service:{url},directory:"/owned/default",model:{providerID:"default",id:"model"},
    effort:{quick:null,standard:null,thorough:null},exportTools:{callbackToken:"owned-test-token",directory:"/owned/native",
      model:{providerID:"private",id:"model"}}},resolve:async () => ({url}),client:() => fake.client,
    mediaPath:async sourceId => {
      expect(db.inTransaction).toBe(false);
      paths.push(sourceId);
      return path;
    },connectionScreening:{identity:"owned-nomination-fixture",judge:async () => 1}});
  try {
    const store = new SqliteStore(db), runs = new SqliteRunRepository(db,ids), ops = new SqliteRunOperations(db,ids);
    for (const [id,text] of [[subject,"https://example.test/one\nhttps://example.test/two"],["owned-nominated-candidate","Owned candidate"]]) store.saveThought({id,text,title:null,titleAuthor:null,
      author:"user",kind:"captured-original",createdAt:ids.now(),origin:"fixture",parentId:null,sourceIds:[]});
    initializeMediaStore(db,"native-prompt-owned-store");
    saveMediaSource(db,{requestKey:"owned-prompt-upload",sha256:new Uint8Array(32),thought:{id:original,title:null,titleAuthor:null,
      text:null,author:"source",kind:"media-original",createdAt:ids.now(),origin:"media-import",parentId:null,sourceIds:[],
      mediaSource:{id:source,name:"test.png",mimeType:"image/png",byteLength:1,fileAuthorship:"unverified",
        clarification:null,clarificationAuthor:null}}});
    const search = store.searchSessions(ids), {session} = search.create("user","owned-search",{}), composer = search.openComposer("user",session.id);
    const searchTurn = search.admitTurn("user",session.id,"owned-question",{text:"What did I write?",startingThoughtIds:[],
      requestClock:{at:ids.now(),timeZone:"UTC"},composerId:composer.composerId,contextToken:composer.contextToken});
    const ideas = new SqliteEvolveSessions(db,ids,true), conversation = ideas.create(subject);
    const ideaTurn = ideas.admit(conversation.id,"owned-ideas",{text:"Ideas fixture message",parentId:subject}).turn;
    const classic = new RunAdmissionService({...ids,repository:runs}).admit("user","evolve",{parentId:subject,text:"Classic fixture contribution"}).run;
    const weave = ops.admitWeave("user",{subjectId:subject,triggerId:"owned-weave"});
    const media = ops.admitWeave("user",{subjectId:original,triggerId:`media-import:${source}`});
    const report = new SqliteAgenticExports(db,ids).admit("user",{request:"Owned report request"});
    for (const [run,agent,completion] of [
      [load(db,searchTurn.run.id),"thoughtloom-search","thoughtloom_submit_search_reply"],
      [weave,"thoughtloom-weaver","thoughtloom_complete_weave"],
      [media,"thoughtloom-weaver","thoughtloom_complete_weave"],
      [classic,"thoughtloom-evolve","thoughtloom_complete_evolve"],
      [load(db,ideaTurn.runId),"thoughtloom-ideas","thoughtloom_submit_ideas_reply"],
      [report,"thoughtloom-export","thoughtloom_submit_report"],
    ] as const) {
      for (let i = 0; i < 10 && !fake.submitted.has(run.promptId); i++) await worker.tick(run.id);
      const sent = fake.submitted.get(run.promptId);
      if (sent === undefined) throw new Error(`Owned ${agent} prompt was not submitted`);
      const steps = db.query<{input:string; envelope: string | null; result: string | null},[string]>(
        "SELECT input,envelope_json AS envelope,result_json AS result FROM run_steps WHERE run_id=?").all(run.id);
      expect(steps).toEqual([{input:sent.input,envelope:null,result:null}]);
      expect(fake.sessions.get(sent.sessionId)?.agent).toBe(agent);
      expect(sent.input).toContain(completion);
      expect(sent.input).not.toMatch(/Return exactly one|strict (?:JSON|version)|complete envelope|capability-result|capabilities listed/i);
      if (run.id === weave.id || run.id === classic.id || run.id === media.id) expect(sent.input).toContain("required before completion");
      if (run.id === weave.id) {
        expect(sent.input).toContain("continue searching beyond the nominations");
        expect(sent.input).toContain("A bare URL invites a source-grounded summary");
        expect(sent.input).toContain("write a coherent interpretation");
        expect(sent.input).toContain("call thoughtloom_interpretation separately for each successfully read source");
        expect(sent.input).toContain("searchable sibling under the fixed subject");
        expect(sent.input).toContain("include readable Markdown source links directly in its text");
        expect(sent.input).toContain("Follow relevant links");
        expect(sent.input).toContain("Save successful summaries even when other sources fail");
        expect(sent.input).toContain("If a source is inaccessible or retrieval fails, disclose the limitation in the final outcome");
      } else {
        expect(sent.input).not.toContain("For a bare list of links");
      }
      if (run.id === media.id) {
        expect(sent.input).toContain("Open the authorized original first");
        expect(sent.input).toContain("summarize the authorized original");
        expect(sent.input).toContain(path);
      }
      if (agent === "thoughtloom-ideas") expect(JSON.parse(sent.input)).toMatchObject({kind:"ideas-job",context:{turnId:ideaTurn.id,history:[]}});
      expect(paths).toEqual(run.id === media.id || agent === "thoughtloom-evolve" || agent === "thoughtloom-ideas" || agent === "thoughtloom-export" ?
        [source] : []);
    }
  } finally { await worker.drain(); db.close(); }
});

test("injecting a legacy worker transport cannot claim an unqualified or previously submitted run", async () => {
  const db = new Database(":memory:"), ids = sources();
  migrate(db,logger);
  let touches = 0;
  const worker = new RunWorker({db,...ids,bindingFor:() => { touches++; return null; },native:() => {
    touches++; throw new Error("Legacy execution reached an injected transport");
  }});
  try {
    new SqliteStore(db).saveThought({id:subject,text:"Owned subject",title:null,titleAuthor:null,author:"user",
      kind:"captured-original",createdAt:ids.now(),origin:"fixture",parentId:null,sourceIds:[]});
    const ops = new SqliteRunOperations(db,ids), runs = new SqliteRunRepository(db,ids);
    const unchecked = ops.admitWeave("user",{subjectId:subject,triggerId:"owned-new"});
    await worker.tick(unchecked.id);
    expect(load(db,unchecked.id).generation).toBe(0);
    const previous = ops.admitWeave("user",{subjectId:subject,triggerId:"owned-predecessor"});
    // Seed the retained historical input and phase without running old application execution.
    db.run("UPDATE run_steps SET input=? WHERE run_id=?",["Retained historical prompt",previous.id]);
    db.run("UPDATE run_steps SET state='submitting' WHERE run_id=?",[previous.id]);
    db.run("UPDATE runs SET status='submitting',generation=1 WHERE id=?",[previous.id]);
    await worker.tick(previous.id);
    expect(load(db,previous.id)).toMatchObject({status:"submitting",generation:1});
    expect(touches).toBe(0);
    runs.stop(previous.id);
    expect(load(db,previous.id).status).toBe("interrupted");
    expect(new SqliteRunProtocolRepository(db,logger).steps(previous.id)).toMatchObject([{input:"Retained historical prompt"}]);
  } finally { worker.pause(); await worker.drain(); db.close(); }
});
