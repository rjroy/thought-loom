import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { RunWorker } from "../src/agent/worker";
import { captureBackup } from "../src/backup/capture";
import { BackupCaptureError } from "../src/backup/capture-files";
import { restoreBackup } from "../src/backup/restore-staging";
import { startDaemon } from "../src/daemon/runtime";
import { createLogger } from "../src/logging";
import { SqliteContextualExportAuthority } from "../src/storage/contextual-export-authority";
import { ContextualExportReads } from "../src/storage/contextual-export-read";
import { initializeContextualSchema } from "../src/storage/contextual-schema";
import { ExecutionOwnerLease } from "../src/storage/execution-owner";
import { migrate, SqliteStore } from "../src/storage/sqlite";

const logger = createLogger("error",() => {});
const credentials = {user:"fixture-user-token-01234567890123456789",ai:"fixture-agent-token-01234567890123456789"};

function contextualSchema(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='contextual_admissions'").get() !== null;
}

test("logical-11 round trip preserves ordinary data and contextual capture refuses without publishing", async () => {
  const dir = await mkdtemp(join("/tmp/opencode","contextual-backup-"));
  const databasePath = join(dir,"source.sqlite"), mediaDirectory = `${databasePath}.media`, outputDirectory = join(dir,"snapshots");
  let lease: ExecutionOwnerLease | undefined;
  let db: Database | undefined;
  try {
    await mkdir(outputDirectory,{mode:0o700});
    const daemon = await startDaemon({dbPath:databasePath,port:0,credentials},() => {},{logSink:() => {}});
    try {
      db = new Database(databasePath);
      expect(contextualSchema(db)).toBe(false);
      new SqliteStore(db).saveThought({id:"owned-thought",text:"retained synthetic history",title:"Owned title",titleAuthor:"user",
        author:"user",kind:"captured-original",createdAt:"2030-01-01T00:00:00.000Z",origin:"fixture",parentId:null,sourceIds:[]});
      db.close(); db = undefined;
    } finally { await daemon.stop(); }
    const snapshot = await captureBackup({databasePath,mediaDirectory,outputDirectory,logger});
    const manifest = JSON.parse(await readFile(join(snapshot.snapshotDirectory,"manifest.json"),"utf8"));
    expect(manifest.appSchema).toBe("thoughtloom-logical-11");
    const restored = await restoreBackup({snapshotDirectory:snapshot.snapshotDirectory,targetDirectory:join(dir,"restored"),
      restoredAt:"2030-01-02T00:00:00.000Z",logger});
    const target = new Database(restored.databasePath,{readonly:true,create:false});
    try {
      expect(contextualSchema(target)).toBe(false);
      expect(target.query("SELECT id,text FROM thoughts WHERE id='owned-thought'").get()).toEqual({id:"owned-thought",text:"retained synthetic history"});
      expect(target.query("SELECT title,title_author AS author FROM thought_titles WHERE thought_id='owned-thought'").get()).toEqual({title:"Owned title",author:"user"});
    } finally { target.close(); }
    lease = await ExecutionOwnerLease.acquire(databasePath,logger);
    db = new Database(databasePath);
    migrate(db,logger);
    lease.register(db);
    initializeContextualSchema(db,lease);
    const authority = new SqliteContextualExportAuthority(db,lease,logger);
    const identity = authority.prepareAdmission({runId:"owned-run",rootSessionId:"owned-root",inputId:"owned-input",
      input:"owned frozen input",createdAt:"2030-01-01T00:00:00.000Z",intent:{request:"Owned export"}});
    authority.confirmAdmission({...identity,source:"native-ack"});
    const worker = new RunWorker({db,executionOwner:lease,logger,id:() => "unused",now:() => "2030-01-01T00:00:00.000Z"});
    const result = new ContextualExportReads(db,authority,logger,id => worker.allowsContextualCallback(id)).invoke({rootSessionId:"owned-root",assistantMessageId:"owned-assistant",
      toolCallId:"owned-call",request:{capability:"readThought",arguments:{id:"owned-thought"}}});
    expect(result).toMatchObject({type:"thought",thought:{id:"owned-thought"}});
    expect(db.query("SELECT COUNT(*) AS n FROM contextual_read_receipts").get()).toEqual({n:1});
    const before = (await readdir(outputDirectory)).sort();
    const originalManifest = await readFile(join(snapshot.snapshotDirectory,"manifest.json"));
    let captureError: unknown;
    try { await captureBackup({databasePath,mediaDirectory,outputDirectory,logger}); }
    catch (error) { captureError = error; }
    expect(captureError).toBeInstanceOf(BackupCaptureError);
    if (!(captureError instanceof BackupCaptureError)) throw new Error("Expected typed capture refusal");
    expect(captureError.code).toBe("unsupported-schema");
    expect((await readdir(outputDirectory)).sort()).toEqual(before);
    expect(await readFile(join(snapshot.snapshotDirectory,"manifest.json"))).toEqual(originalManifest);
  } finally {
    db?.close(); lease?.release();
    await rm(dir,{recursive:true,force:true});
  }
},30000);
