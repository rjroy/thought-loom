import type { Database } from "bun:sqlite";
import { renderExportReport, type ExportIntent, type ExportSource } from "../../src/domain/agentic-export";
import type { RunRecord, RunSources } from "../../src/domain/run";
import { insertRun } from "../../src/storage/run-record";

/** Synthesize retained rows from a predecessor: not an application admission or completion path. */
export function seedLegacyExport(db: Database, sources: RunSources, intent?: ExportIntent): RunRecord {
  const run: RunRecord = {id:sources.id(),kind:"export",status:"queued",sessionId:sources.sessionId?.() ?? sources.id(),
    promptId:sources.promptId?.() ?? sources.id(),createdAt:sources.now(),generation:0,inputThoughtId:null,nativeState:"unknown"};
  insertRun(db,run);
  if (intent) db.run("INSERT INTO export_intents(run_id,request,effort) VALUES (?,?,?)",[run.id,intent.request,intent.effort]);
  return run;
}

/** A closed historical artifact with the original saved Markdown and source attribution. */
export function seedLegacyExportReport(db: Database, run: RunRecord, input: string, markdown: string, sources: readonly ExportSource[]) {
  return db.transaction(() => {
    db.run("UPDATE run_steps SET input=? WHERE run_id=? AND position=0",[input,run.id]);
    db.run("UPDATE run_steps SET state='completed',native_state='completed',envelope_json=? WHERE run_id=? AND position=0",
      [JSON.stringify({version:1,kind:"report",markdown,sourceThoughtIds:sources.map(source => source.id)}),run.id]);
    const rendered = renderExportReport(markdown,sources);
    db.run("INSERT INTO export_reports(run_id,prompt_id,markdown,sources_json) VALUES (?,?,?,?)",
      [run.id,run.promptId,rendered,JSON.stringify(sources)]);
    db.run("UPDATE runs SET status='completed',generation=generation+1 WHERE id=?",[run.id]);
    return {runId:run.id,markdown:rendered,sources};
  }).immediate();
}
