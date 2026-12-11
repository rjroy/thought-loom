import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import { record } from "../src/domain/validation";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { searchToolNames } from "../src/storage/search-tool-actions";
import { drive, knowledge, logger, now, setup, status } from "./agentic-search-capability-fixture";
import { NativeSearchClient, nativeDiscovery, nativeSearchConfig, nativeSearchService, type NativeSearchProgram } from "./agentic-search-native-client";

async function fixture(program: NativeSearchProgram, action: (context: {
  db: Database; store: SqliteStore; worker: ConfiguredRunWorker; client: NativeSearchClient; id: () => string;
  restart: (runId: string) => Promise<void>;
}) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join("/tmp/opencode", "search-native-capabilities-")), path = join(dir, "owned.sqlite");
  const db = new Database(path);
  let worker: ConfiguredRunWorker | undefined;
  try {
    migrate(db, logger);
    let sequence = 0;
    const id = () => `fixture${String(++sequence).padStart(24, "0")}`;
    const store = new SqliteStore(db), client = new NativeSearchClient(program);
    const makeWorker = () => new ConfiguredRunWorker({db,config:nativeSearchConfig,id,now,logger,
      resolve:async () => ({url:nativeSearchService}),client:() => client});
    worker = makeWorker();
    client.connect(worker);
    const restart = async (runId: string) => {
      if (!worker) throw new Error("missing worker");
      worker.pause(); await worker.drain();
      // A separate SQLite connection must see the durable receipts before the new worker reads them.
      const reopened = new Database(path, {readonly:true});
      try {
        expect(reopened.query("SELECT count(*) AS n FROM native_workflow_tool_receipts WHERE run_id=?").get(runId))
          .toEqual(db.query("SELECT count(*) AS n FROM native_workflow_tool_receipts WHERE run_id=?").get(runId));
      } finally { reopened.close(); }
      worker = makeWorker(); client.connect(worker);
      await worker.tick(runId);
    };
    await action({db,store,worker,client,id,restart});
  } finally {
    if (worker) { worker.pause(); await worker.drain(); }
    db.close(); rmSync(dir,{recursive:true,force:true});
  }
}

const findArgs = {query:"cobalt",authors:[],kinds:[],from:null,until:null,sort:"oldest",limit:25,cursor:null};
const proposal = {thoughtId:"target",why:"A useful recorded thought",evidenceThoughtIds:[]};
const answer = {reply:"Found the recorded thought.",disposition:"done",sourceThoughtIds:["target"]};
const safeAnswer = {reply:"No further publication.",disposition:"done",sourceThoughtIds:[]};

test("configured search worker executes find, full read and discovery within one native conversation", async () => {
  await fixture(nativeDiscovery(answer.reply), async ({db,store,worker,client,id,restart}) => {
    const {runId} = setup(db,store,id), before = knowledge(db);
    await drive(worker,db,runId);
    expect(client.scriptErrors).toEqual([]);
    expect(status(db,runId)).toBe("completed");
    expect(client.prompts).toHaveLength(1);
    const first = client.prompts[0]; if (!first) throw new Error("missing initial prompt");
    expect(first.text).not.toContain("REJECTED-SENTINEL");
    expect(client.sessions.get(first.sessionID)?.permissions).toEqual([
      {action:"*",resource:"*",effect:"deny"}, ...[...searchToolNames].sort().map(action => ({action,resource:"*",effect:"allow" as const})),
    ]);
    const receipts = db.query("SELECT tool,disposition,content,content_sha256 FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal").all(runId) as
      {tool:string; disposition:string; content:string; content_sha256:string}[];
    expect(receipts.map(item => item.tool)).toEqual(["thoughtloom_find_thoughts","thoughtloom_read_thought","thoughtloom_add_discovery","thoughtloom_submit_search_reply"]);
    expect(receipts.map(item => item.disposition)).toEqual(["accepted","accepted","accepted","accepted"]);
    expect(JSON.stringify(receipts)).not.toContain("REJECTED-SENTINEL");
    expect(JSON.parse(receipts[0]?.content ?? "null")).toMatchObject({type:"page",items:[{id:"target"}]});
    expect(JSON.parse(receipts[1]?.content ?? "null")).toMatchObject({type:"thought",thought:{id:"target"}});
    expect(JSON.parse(receipts[2]?.content ?? "null")).toMatchObject({outcome:"added"});
    expect(receipts.every(item => /^[0-9a-f]{64}$/.test(item.content_sha256))).toBe(true);
    expect(db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id='target'").get(runId)).toEqual({full_read:1});
    expect(db.query("SELECT prompt_id,envelope_json,result_json FROM run_steps WHERE run_id=? ORDER BY position").all(runId))
      .toEqual([{prompt_id:first.id,envelope_json:null,result_json:null}]);
    expect(db.query("SELECT thought_id,why,removed_at FROM search_discoveries").all()).toEqual([{thought_id:"target",why:proposal.why,removed_at:null}]);
    expect(db.query("SELECT text,disposition FROM search_messages WHERE run_id=? AND role='assistant'").get(runId))
      .toEqual({text:answer.reply,disposition:"done"});
    expect(db.query("SELECT open_slot FROM search_turns WHERE run_id=?").get(runId)).toEqual({open_slot:0});
    expect(knowledge(db)).toEqual(before);
    const occurrences = db.query("SELECT rowid,* FROM search_discoveries").all();
    await restart(runId);
    expect(client.prompts).toHaveLength(1);
    expect(db.query("SELECT tool,disposition,content,content_sha256 FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal").all(runId)).toEqual(receipts);
    expect(db.query("SELECT rowid,* FROM search_discoveries").all()).toEqual(occurrences);
    expect(knowledge(db)).toEqual(before);
  });
});

for (const attempt of ["discovery","citation"] as const) test(`a later turn cannot reuse a prior run's full read for ${attempt}`, async () => {
  let turn = 0, refused: unknown;
  const firstProgram = nativeDiscovery(answer.reply);
  await fixture(async tools => {
    if (++turn === 1) return firstProgram(tools);
    refused = await tools.call(attempt === "discovery" ? "thoughtloom_add_discovery" : "thoughtloom_submit_search_reply",
      attempt === "discovery" ? proposal : answer);
    await tools.call("thoughtloom_submit_search_reply",safeAnswer);
  }, async ({db,store,worker,client,id}) => {
    const {sessions,session,runId} = setup(db,store,id), before = knowledge(db);
    await drive(worker,db,runId);
    expect(status(db,runId)).toBe("completed");
    expect(db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id='target'").get(runId)).toEqual({full_read:1});
    const previous = db.query("SELECT rowid,* FROM search_discoveries").all();
    const composer = sessions.openComposer("user",session.id);
    const next = sessions.admitTurn("user",session.id,"followup",{text:"Continue the search",startingThoughtIds:[],
      requestClock:{at:"2030-01-01T12:00:00Z",timeZone:"UTC"},composerId:composer.composerId,contextToken:composer.contextToken});
    await drive(worker,db,next.run.id);
    expect(client.scriptErrors).toEqual([]);
    expect(status(db,next.run.id)).toBe("completed");
    expect(refused).toMatchObject({ok:false});
    expect(client.prompts).toHaveLength(2);
    expect(client.prompts[1]?.sessionID).not.toBe(client.prompts[0]?.sessionID);
    expect(db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id='target'").get(next.run.id)).not.toEqual({full_read:1});
    expect(db.query("SELECT rowid,* FROM search_discoveries").all()).toEqual(previous);
    expect(db.query("SELECT count(*) AS n FROM search_messages WHERE run_id=? AND role='assistant' AND text=?").get(next.run.id,answer.reply)).toEqual({n:0});
    expect(knowledge(db)).toEqual(before);
  });
});

test("a candidate alone is not a full-read witness for publication", async () => {
  let refused: unknown;
  await fixture(async ({call}) => {
    const page = record(await call("thoughtloom_find_thoughts",findArgs));
    expect(page).toMatchObject({type:"page",items:[{id:"target"}]});
    refused = await call("thoughtloom_add_discovery",proposal);
    await call("thoughtloom_submit_search_reply",safeAnswer);
  }, async ({db,store,worker,client,id}) => {
    const {runId} = setup(db,store,id), before = knowledge(db);
    await drive(worker,db,runId);
    expect(client.scriptErrors).toEqual([]);
    expect(status(db,runId)).toBe("completed");
    expect(refused).toMatchObject({ok:false});
    expect(client.prompts).toHaveLength(1);
    expect(db.query("SELECT full_read FROM run_context WHERE run_id=? AND kind='thought' AND ref_id='target'").get(runId)).toEqual({full_read:0});
    expect(db.query("SELECT count(*) AS n FROM search_discoveries").get()).toEqual({n:0});
    expect(knowledge(db)).toEqual(before);
  });
});

test("search denies an ordinary knowledge-write request before any library effect", async () => {
  let denied: string | null | undefined;
  await fixture(async ({probe,call}) => {
    denied = await probe("thoughtloom_development",{parentId:"target",text:"FORBIDDEN-WRITE",sourceIds:[]});
    await call("thoughtloom_submit_search_reply",safeAnswer);
  }, async ({db,store,worker,client,id}) => {
    const {sessions,runId} = setup(db,store,id), before = knowledge(db);
    await drive(worker,db,runId);
    expect(client.scriptErrors).toEqual([]);
    expect(status(db,runId)).toBe("completed");
    expect(denied).toBeNull();
    expect(client.prompts).toHaveLength(1);
    expect(db.query("SELECT count(*) AS n FROM search_discoveries").get()).toEqual({n:0});
    expect(knowledge(db)).toEqual(before);
    expect("addDiscovery" in sessions).toBe(false);
    expect("finalizeReply" in sessions).toBe(false);
  });
});
