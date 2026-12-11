import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfiguredRunWorker } from "../src/agent/configured-worker";
import type { SearchClockDependencies } from "../src/domain/search-time";
import { migrate, SqliteStore } from "../src/storage/sqlite";
import { logger, now } from "./agentic-search-capability-fixture";
import { NativeSearchClient, nativeSearchConfig, nativeSearchService, type NativeSearchProgram } from "./agentic-search-native-client";

export const cobaltQuery = {query:"cobalt",authors:[],kinds:[],from:null,until:null,sort:"oldest",limit:25,cursor:null};
export const searchReplyTool = "thoughtloom_submit_search_reply";
export const addDiscoveryTool = "thoughtloom_add_discovery";
export const proposal = (thoughtId = "target") => ({thoughtId,why:"A useful recorded thought",evidenceThoughtIds:[]});
export const replyArguments = (reply = "Found the recorded thought.", sourceThoughtIds: readonly string[] = [], disposition: "done" | "awaiting-user" = "done") =>
  ({reply,disposition,sourceThoughtIds});

export function nativeWorker(db: Database, client: NativeSearchClient, id: () => string, nowSource = now, searchClock?: SearchClockDependencies) {
  const worker = new ConfiguredRunWorker({db,id,now:nowSource,logger,searchClock,config:nativeSearchConfig,
    resolve:async () => ({url:nativeSearchService}),client:() => client});
  client.connect(worker);
  return worker;
}

export async function nativeFixture(program: NativeSearchProgram,
  action: (db: Database, store: SqliteStore, worker: ConfiguredRunWorker, client: NativeSearchClient, id: () => string) => Promise<void>,
  nowSource = now, searchClock?: SearchClockDependencies): Promise<void> {
  const dir = mkdtempSync(join("/tmp/opencode","owned-native-search-test-")), db = new Database(join(dir,"owned.sqlite"));
  try {
    migrate(db,logger); let sequence = 0;
    const id = () => `fixture${String(++sequence).padStart(24,"0")}`;
    const client = new NativeSearchClient(program), worker = nativeWorker(db,client,id,nowSource,searchClock);
    try { await action(db,new SqliteStore(db),worker,client,id); }
    finally { worker.pause(); await worker.drain(); }
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
}

export function receipts(db: Database, runId: string) {
  return db.query<{tool: string; content: string; disposition: "accepted" | "refused-no-effect"},[string]>(
    "SELECT tool,content,disposition FROM native_workflow_tool_receipts WHERE run_id=? ORDER BY ordinal").all(runId);
}
