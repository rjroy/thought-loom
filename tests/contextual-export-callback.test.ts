import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { createContextualToolsRoute } from "../src/daemon/contextual-tools-route";
import { readCapabilityResult, parseCapabilityRequest } from "../src/domain/capability";
import { RejectionService } from "../src/domain/rejection";
import { TitleService } from "../src/domain/title";
import { createLogger } from "../src/logging";
import { capabilityReadExposures } from "../src/storage/capability-read";
import { ContextualExportReads, exportReadGrants, type ContextualExportAuthority } from "../src/storage/contextual-export-read";
import { SqliteRejectionRepository } from "../src/storage/rejection";
import { scopedRunVisibility } from "../src/storage/run-fences";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { SqliteTitleRepository } from "../src/storage/title";

const credential = "fixture-private-bridge-credential";
const logger = createLogger("error", () => {});
const path = "/internal/contextual-tools/invoke";
const invocation = {
  rootSessionId: "fixture-root",
  assistantMessageId: "fixture-assistant",
  toolCallId: "fixture-call",
  capability: "readThought",
  arguments: { id: "visible" },
};

function setup(options: {asyncReceipt?: boolean} = {}) {
  const db = new Database(":memory:");
  migrate(db, logger);
  const store = new SqliteStore(db);
  for (const [id, text] of [["visible", "synthetic eligible thought"], ["other", "synthetic other thought"]] as const) {
    store.saveThought({ id, text, title: null, titleAuthor: null, author: "user", kind: "captured-original",
      createdAt: "2030-01-01T00:00:00.000Z", origin: "fixture", parentId: null, sourceIds: [] });
  }
  store.saveThought({ id:"derived", text:"synthetic derived thought", title:null, titleAuthor:null, author:"ai", kind:"ai-interpretation",
    createdAt:"2030-01-01T00:00:00.000Z", origin:"fixture", parentId:"other", sourceIds:["visible"] });
  const rejection = new RejectionService(new SqliteRejectionRepository(db, logger));
  // Test-owned admission and receipt state, not a production schema proposal.
  // No legacy step is made.
  db.exec(`CREATE TABLE fixture_grant (
    run_id TEXT PRIMARY KEY, root_session_id TEXT NOT NULL, input_id TEXT NOT NULL,
    claim_generation INTEGER NOT NULL, current_generation INTEGER NOT NULL,
    active INTEGER NOT NULL, confirmed INTEGER NOT NULL
  );
  CREATE TABLE fixture_receipt (
    run_id TEXT NOT NULL, input_id TEXT NOT NULL,
    root_session_id TEXT NOT NULL, assistant_message_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
    request_json TEXT NOT NULL, result_json TEXT NOT NULL,
    PRIMARY KEY(run_id,input_id,root_session_id,assistant_message_id,tool_call_id)
  );
  CREATE TABLE fixture_exposure (run_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL,
    PRIMARY KEY(run_id,kind,ref_id));
  CREATE TRIGGER fixture_rejection_fence AFTER INSERT ON rejected_thoughts
  BEGIN
    UPDATE fixture_grant SET active=0 WHERE run_id IN (
      SELECT run_id FROM fixture_exposure WHERE kind='thought' AND ref_id=NEW.thought_id
    );
  END;
  INSERT INTO fixture_grant VALUES ('fixture-run','fixture-root','fixture-input',1,1,1,1);`);

  const app = new Hono();
  const inTransaction = () => {
    if (!db.inTransaction) throw new Error("Fixture authority requires the broker transaction");
  };
  const authority: ContextualExportAuthority = {
    authorize(rootSessionId) {
      inTransaction();
      const row = db.query<{runId:string;rootSessionId:string;inputId:string;claimGeneration:number;currentGeneration:number;active:number;confirmed:number},[string]>(
        `SELECT run_id AS runId,root_session_id AS rootSessionId,input_id AS inputId,claim_generation AS claimGeneration,
          current_generation AS currentGeneration,active,confirmed FROM fixture_grant WHERE root_session_id=?`).get(rootSessionId);
      if (!row) return null;
      const visible = scopedRunVisibility(rejection);
      const receipts = db.query<{requestJson:string;resultJson:string},[string,string]>(
        "SELECT request_json AS requestJson,result_json AS resultJson FROM fixture_receipt WHERE run_id=? AND input_id=?").all(row.runId,row.inputId);
      for (const receipt of receipts) {
        const request = parseCapabilityRequest(JSON.parse(receipt.requestJson));
        if (request.capability !== "search" && request.capability !== "readThought" && request.capability !== "readConnection" && request.capability !== "readResponse") throw new Error("Invalid fixture receipt");
        const result = readCapabilityResult(request,JSON.parse(receipt.resultJson));
        if (capabilityReadExposures(result).some(({ref}) => visible(ref) === null)) return null;
      }
      return { ...row, active:row.active === 1, confirmed:row.confirmed === 1, capabilities:exportReadGrants };
    },
    receipt(grant, occurrence) {
      inTransaction();
      const row = db.query<{requestJson:string;resultJson:string},[string,string,string,string,string]>(
        `SELECT request_json AS requestJson,result_json AS resultJson FROM fixture_receipt
         WHERE run_id=? AND input_id=? AND root_session_id=? AND assistant_message_id=? AND tool_call_id=?`)
        .get(grant.runId,grant.inputId,occurrence.rootSessionId,occurrence.assistantMessageId,occurrence.toolCallId);
      return row ? {request:JSON.parse(row.requestJson),result:JSON.parse(row.resultJson)} : null;
    },
    saveReceipt(grant, occurrence, receipt) {
      inTransaction();
      db.run("INSERT INTO fixture_receipt VALUES (?,?,?,?,?,?,?)", [grant.runId,grant.inputId,occurrence.rootSessionId,
        occurrence.assistantMessageId,occurrence.toolCallId,JSON.stringify(receipt.request),JSON.stringify(receipt.result)]);
      const result = readCapabilityResult(occurrence.request,receipt.result);
      for (const {ref} of capabilityReadExposures(result)) {
        db.run("INSERT OR IGNORE INTO fixture_exposure VALUES (?,?,?)",[grant.runId,ref.kind,ref.id]);
      }
      return "saved";
    },
  };
  // Deliberately violate the synchronous port to exercise the runtime guard.
  // @ts-expect-error The authority contract rejects asynchronous receipts.
  const selectedAuthority: ContextualExportAuthority = options.asyncReceipt
    ? { ...authority, async saveReceipt() {} }
    : authority;
  const reads = new ContextualExportReads(db,selectedAuthority,logger,id => id === "fixture-run");
  const titles = new TitleService(new SqliteTitleRepository(db,undefined,logger));
  app.route("/",createContextualToolsRoute({credential,reads,logger}));
  const invoke = (body: unknown = invocation, token: string | null = credential) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    return app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const knowledge = () => ["thoughts", "thought_titles", "thought_sources", "thought_source_seals", "connections", "connection_sources", "responses", "response_thoughts", "response_seals"]
    .map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const noLegacyWitness = () => {
    expect(db.query("SELECT * FROM run_steps").all()).toEqual([]);
    expect(db.query("SELECT * FROM run_context WHERE full_read=1").all()).toEqual([]);
  };
  return { db, app, store, rejection, reads, titles, invoke, knowledge, noLegacyWitness };
}

async function fixture(action: (f: ReturnType<typeof setup>) => Promise<void>) {
  const f = setup();
  try { await action(f); } finally { f.db.close(); }
}

async function refused(response: Response) {
  // A missing endpoint is not an authorization refusal.
  expect([400, 401, 403, 409, 422]).toContain(response.status);
  expect(await response.text()).not.toContain("synthetic eligible thought");
}

test("contextual Export callback reads a scoped note without a legacy step or delivery witness", async () => fixture(async f => {
  const before = f.knowledge();
  const response = await f.invoke();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ type: "thought", thought: { id: "visible", text: "synthetic eligible thought" } });
  expect(f.knowledge()).toEqual(before);
  f.noLegacyWitness();
}));

test("contextual Export callback refuses credentials, unrelated roots and inactive or unconfirmed authority", async () => fixture(async f => {
  const before = f.knowledge();
  await refused(await f.invoke(invocation, null));
  await refused(await f.invoke(invocation, "wrong-credential"));
  await refused(await f.invoke({ ...invocation, rootSessionId: "unrelated-root" }));
  f.db.run("UPDATE fixture_grant SET active=0");
  await refused(await f.invoke());
  f.db.run("UPDATE fixture_grant SET active=1, confirmed=0");
  await refused(await f.invoke());
  f.db.run("UPDATE fixture_grant SET confirmed=1, current_generation=2");
  await refused(await f.invoke());
  expect(f.knowledge()).toEqual(before);
  f.noLegacyWitness();
}));

test("contextual Export callback rejects invalid arguments and conflicts for a reused call", async () => fixture(async f => {
  const before = f.knowledge();
  await refused(await f.invoke({ ...invocation, arguments: { id: "visible", actor: "user" } }));
  await refused(await f.invoke({ ...invocation, capability: "development", arguments: { parentId: "visible", text: "forged", sourceIds: [] } }));
  const first = await f.invoke();
  expect(first.status).toBe(200);
  const result = await first.json();
  const replay = await f.invoke();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(result);
  expect((await f.invoke({ ...invocation, arguments: { id: "other" } })).status).toBe(409);
  expect(f.knowledge()).toEqual(before);
  f.noLegacyWitness();
}));

test("contextual Export callback does not disclose rejected fresh or replayed data", async () => fixture(async f => {
  const initial = await f.invoke();
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({ type: "thought", thought: { id: "visible" } });
  f.rejection.rejectThought("user", "visible");
  await refused(await f.invoke());
  const fresh = await f.invoke({ ...invocation, toolCallId: "fresh-call" });
  if (fresh.status === 200) expect(await fresh.json()).toEqual({ type: "thought", thought: null });
  else await refused(fresh);
  f.noLegacyWitness();
}));

test.each(["visible", "derived"])("rejection and restoration of a disclosed dependency permanently fences %s read", async id => fixture(async f => {
  const request = { ...invocation, arguments: { id } };
  const initial = await f.invoke(request);
  expect(initial.status).toBe(200);
  const result = await initial.json();
  expect(result).toMatchObject({type:"thought",thought:{id}});
  if (id === "derived") expect(result).toMatchObject({thought:{sourceIds:["visible"]}});
  f.rejection.rejectThought("user","visible");
  if (id === "derived") {
    const stillVisible = f.rejection.listThoughts({actor:"ai",mode:"normal"}).find(thought => thought.id === "derived");
    expect(stillVisible).toMatchObject({id:"derived",sourceIds:[]});
  }
  await refused(await f.invoke(request));
  f.rejection.restoreThought("user","visible");
  expect(f.db.query("SELECT active FROM fixture_grant WHERE run_id='fixture-run'").get()).toEqual({active:0});
  await refused(await f.invoke(request));
  await refused(await f.invoke({...request,toolCallId:"after-restore"}));
  f.noLegacyWitness();
}));

test("nested contextual core invocation cannot release a result or receipt before outer commit", async () => fixture(async f => {
  f.db.exec("BEGIN IMMEDIATE");
  try {
    expect(() => f.reads.invoke({
      rootSessionId:invocation.rootSessionId, assistantMessageId:invocation.assistantMessageId,
      toolCallId:invocation.toolCallId, request:{capability:"readThought",arguments:{id:"visible"}},
    })).toThrow();
    expect(f.db.query("SELECT * FROM fixture_receipt").all()).toEqual([]);
  } finally { f.db.exec("ROLLBACK"); }
  expect(f.db.query("SELECT * FROM fixture_receipt").all()).toEqual([]);
  f.noLegacyWitness();
}));

test("async receipt adapter cannot release an unrecorded result", async () => {
  const f = setup({asyncReceipt:true});
  try {
    const response = await f.invoke();
    expect([409,500]).toContain(response.status);
    expect(await response.text()).not.toContain("synthetic eligible thought");
    expect(f.db.query("SELECT * FROM fixture_receipt").all()).toEqual([]);
    f.noLegacyWitness();
  } finally { f.db.close(); }
});

test("same occurrence replays retained title while a fresh occurrence reads the current title", async () => fixture(async f => {
  f.titles.setUser("user","visible","Original title");
  const first = await f.invoke();
  expect(first.status).toBe(200);
  const original = await first.json();
  expect(original).toMatchObject({type:"thought",thought:{id:"visible",title:"Original title"}});
  f.titles.setUser("user","visible","Updated title");
  const replay = await f.invoke();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(original);
  const fresh = await f.invoke({...invocation,toolCallId:"title-after-edit"});
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toMatchObject({type:"thought",thought:{id:"visible",title:"Updated title"}});
  f.noLegacyWitness();
}));

test("generation change during receipt insertion refuses without leaking data and rolls back", async () => fixture(async f => {
  f.db.exec(`CREATE TRIGGER fixture_generation_change AFTER INSERT ON fixture_receipt
    BEGIN UPDATE fixture_grant SET current_generation=current_generation+1 WHERE run_id=NEW.run_id; END;`);
  const before = f.knowledge();
  const response = await f.invoke();
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("synthetic eligible thought");
  expect(f.db.query("SELECT * FROM fixture_receipt").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM fixture_exposure").all()).toEqual([]);
  expect(f.db.query("SELECT current_generation FROM fixture_grant").get()).toEqual({current_generation:1});
  expect(f.knowledge()).toEqual(before);
  f.noLegacyWitness();
}));
