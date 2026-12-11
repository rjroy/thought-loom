import { exportSources, renderExportReport } from "../domain/agentic-export";
import { readCapabilityResult } from "../domain/capability";
import { exportDigest, exportIdentity, exportModelContext, exportOccurrenceKey, exportRead, exportReportStagedContent,
  exportToolAgent, exportToolPermissionsJson, exportToolReport, exportToolResultMaxBytes, isExportTool } from "../domain/export-tools";
import { protocolJson } from "../domain/run-protocol";
import type { RawRow } from "./format";
import { check } from "./capture-files";
import type { CapturedTable, SqlSnapshot } from "./records";

interface Records {
  readonly text: (row: RawRow, column: string) => string;
  readonly integer: (row: RawRow, column: string) => bigint;
  readonly table: (snapshot: SqlSnapshot, name: string) => CapturedTable;
}
const pair = (left: string, right: string) => JSON.stringify([left,right]);

/** Validate portable receipt- and report-bytes without consulting a provider or making restored rows executable. */
export function validateExportToolBytes(snapshot: SqlSnapshot, {text,integer,table}: Records): void {
  const modes = snapshot.tables.find(item => item.shape.name === "export_tool_runs")?.rows;
  if (modes === undefined) return;
  const requests = table(snapshot,"export_tool_requests").rows, receipts = table(snapshot,"export_tool_receipts").rows;
  const modeIds = new Set(modes.map(row => text(row,"run_id")));
  if (modeIds.size === 0) { check(requests.length === 0 && receipts.length === 0,"inconsistent-source"); return; }
  const keyed = (name: string, column: string) => new Map(table(snapshot,name).rows.map(row => [text(row,column),row]));
  const runs = keyed("runs","id"), intents = keyed("export_intents","run_id"), bindings = keyed("agent_bindings","run_id");
  const reports = keyed("export_reports","run_id"), thoughts = keyed("thoughts","id");
  const steps = new Map<string,RawRow>(), leases = new Map<string,{runId:string;context:ReturnType<typeof exportModelContext>;toolsEnabled:boolean}>();
  const leaseRows = new Map<string,RawRow>(), byOccurrence = new Map<string,RawRow>(), stages = new Map<string,RawRow>();
  const messageOwners = new Map<string,string>();
  const paired = new Set([...bindings].filter(([,row]) => row.values.installation_id?.storage === "text").map(([id]) => id));
  const pairedActions = new Map<string,RawRow[]>();
  for (const row of snapshot.tables.find(item => item.shape.name === "native_session_actions")?.rows ?? []) {
    const id = text(row,"run_id");
    if (!modeIds.has(id)) continue;
    const actions = pairedActions.get(id) ?? [];
    actions.push(row); pairedActions.set(id,actions);
  }
  const nullable = (row: RawRow, column: string) => row.values[column]?.storage === "null" ? null : text(row,column);
  const fullReads = new Set(table(snapshot,"run_context").rows.filter(row => text(row,"kind") === "thought" && integer(row,"full_read") === 1n)
    .map(row => pair(text(row,"run_id"),text(row,"ref_id"))));
  try {
    for (const row of table(snapshot,"run_steps").rows) {
      const runId = text(row,"run_id");
      if (!modeIds.has(runId)) continue;
      check(integer(row,"position") === 0n && !steps.has(runId) &&
        nullable(row,"envelope_json") === null && nullable(row,"result_json") === null,"inconsistent-source");
      steps.set(runId,row);
    }
    for (const row of modes) {
      const id = text(row,"run_id"), run = runs.get(id), step = steps.get(id), binding = bindings.get(id);
      check(run !== undefined && step !== undefined && intents.has(id) && text(run,"kind") === "export" &&
        text(step,"prompt_id") === text(run,"prompt_id") && integer(row,"version") === 1n &&
        text(row,"agent") === exportToolAgent &&
        (binding === undefined || (text(binding,"session_id") === text(run,"session_id") &&
          integer(binding,"protocol_version") === 1n && text(binding,"permissions_json") === exportToolPermissionsJson)),"inconsistent-source");
      const protectedSession = integer(row,"protected");
      check(paired.has(id) ? protectedSession === 0n :
        (protectedSession === 0n || (protectedSession === 1n && binding !== undefined && nullable(step,"input") !== null)) &&
        (protectedSession === 1n || text(step,"state") === "prepared"),"inconsistent-source");
      check((text(run,"status") === "completed") === reports.has(id),"inconsistent-source");
    }
    const modeRows = new Map(modes.map(row => [text(row,"run_id"),row]));
    for (const row of requests) {
      const runId = text(row,"run_id"), requestId = text(row,"request_id"), mode = modeRows.get(runId), run = runs.get(runId);
      const step = steps.get(runId);
      check(mode !== undefined && run !== undefined && step !== undefined && text(step,"state") !== "prepared" && integer(mode,"protected") === 1n,"inconsistent-source");
      const context = exportModelContext({sessionId:text(run,"session_id"),promptId:text(run,"prompt_id"),requestId,results:JSON.parse(text(row,"results_json"))});
      check(protocolJson(context.results) === text(row,"results_json") && [0n,1n].includes(integer(row,"tools_enabled")),"inconsistent-source");
      leases.set(pair(runId,requestId),{runId,context,toolsEnabled:integer(row,"tools_enabled") === 1n}); leaseRows.set(pair(runId,requestId),row);
    }
    for (const row of receipts) {
      const runId = text(row,"run_id"), requestId = text(row,"request_id"), tool = text(row,"tool");
      const messageId = exportIdentity(text(row,"message_id")), toolCallId = exportIdentity(text(row,"tool_call_id"));
      const lease = leaseRows.get(pair(runId,requestId));
      const message = pair(runId,messageId), previous = messageOwners.get(message);
      check(isExportTool(tool) && lease !== undefined && integer(lease,"tools_enabled") === 1n &&
        (previous === undefined || previous === requestId) && /^[a-f0-9]{64}$/.test(text(row,"arguments_sha256")),"inconsistent-source");
      messageOwners.set(message,requestId);
      byOccurrence.set(pair(runId,exportOccurrenceKey({messageId,toolCallId})),row);
      const disposition = text(row,"disposition"), report = nullable(row,"report_json"), content = nullable(row,"content");
      const args = nullable(row,"arguments_json"), thoughtId = nullable(row,"thought_id");
      check(content === null ? nullable(row,"content_sha256") === null :
        Buffer.byteLength(content) <= exportToolResultMaxBytes && exportDigest(content) === nullable(row,"content_sha256"),"inconsistent-source");
      if (disposition === "refused-no-effect") {
        check(args === null && report === null && thoughtId === null && (content === null ||
          ["citation_not_eligible","report_already_staged","result_too_large","invalid_arguments"].some(code => content === protocolJson({ok:false,code}))),"inconsistent-source");
        continue;
      }
      check(disposition === "accepted" && content !== null,"inconsistent-source");
      if (tool === "thoughtloom_submit_report") {
        check(report !== null && args === null && thoughtId === null && content === exportReportStagedContent && !stages.has(runId) &&
          exportDigest(report) === text(row,"arguments_sha256"),"inconsistent-source");
        exportToolReport(JSON.parse(report)); stages.set(runId,row);
      } else {
        check(args !== null && report === null && exportDigest(args) === text(row,"arguments_sha256"),"inconsistent-source");
        const input: unknown = JSON.parse(args), output: unknown = JSON.parse(content);
        const result = readCapabilityResult(exportRead(tool,input),output);
        check(protocolJson(input) === args && protocolJson(output) === content &&
          (result.type === "thought" ? result.thought?.id ?? null : null) === thoughtId &&
          (thoughtId === null || thoughts.has(thoughtId) && fullReads.has(pair(runId,thoughtId))),"inconsistent-source");
      }
    }
    for (const {runId,context,toolsEnabled} of leases.values()) {
      check(toolsEnabled || stages.has(runId),"inconsistent-source");
      for (const witness of context.results) {
        const row = byOccurrence.get(pair(runId,exportOccurrenceKey(witness)));
        check(row !== undefined && nullable(row,"content_sha256") === witness.contentSha256 && text(row,"request_id") !== context.requestId,"inconsistent-source");
      }
    }
    for (const runId of modeIds) {
      if (paired.has(runId)) {
        const published = reports.get(runId), step = steps.get(runId), evidence = new Set<string>();
        let report: ReturnType<typeof exportToolReport> | undefined;
        for (const action of (pairedActions.get(runId) ?? []).sort((a,b) => Number(integer(a,"ordinal")-integer(b,"ordinal")))) {
          const tool = text(action,"tool"), args = JSON.parse(text(action,"arguments_json"));
          const thoughtId = nullable(action,"thought_id"), stage = nullable(action,"publication_json");
          check(!report,"inconsistent-source");
          if (tool === "thoughtloom_submit_report") {
            report = exportToolReport(args);
            check(thoughtId === null && stage === protocolJson(report) &&
              nullable(action,"result_json") === exportReportStagedContent && report.sourceThoughtIds.every(id => evidence.has(id)),"inconsistent-source");
          } else {
            check(tool === "thoughtloom_read_thought" && thoughtId !== null && stage === null && nullable(action,"result_json") === null &&
              thoughts.has(thoughtId) && fullReads.has(pair(runId,thoughtId)),"inconsistent-source");
            const request = exportRead(tool,args);
            check(request.capability === "readThought" && request.arguments.id === thoughtId,"inconsistent-source");
            evidence.add(thoughtId);
          }
        }
        if (published) {
          check(report !== undefined && step !== undefined && text(step,"state") === "completed" && text(step,"native_state") === "completed" &&
            text(step,"prompt_id") === text(published,"prompt_id"),"inconsistent-source");
          const sources = exportSources(JSON.parse(text(published,"sources_json")));
          check(protocolJson(sources.map(source => source.id)) === protocolJson(report.sourceThoughtIds) &&
            renderExportReport(report.markdown,sources) === text(published,"markdown"),"inconsistent-source");
        }
        continue;
      }
      const stage = stages.get(runId), published = reports.get(runId), step = steps.get(runId);
      if (published) check(stage !== undefined && step !== undefined && text(step,"state") === "completed" && text(step,"prompt_id") === text(published,"prompt_id"),"inconsistent-source");
      if (!stage) continue;
      const report = exportToolReport(JSON.parse(text(stage,"report_json")));
      const context = leases.get(pair(runId,text(stage,"request_id")))?.context;
      check(context !== undefined,"inconsistent-source");
      const evidence = new Set(context.results.map(witness => {
        const row = byOccurrence.get(pair(runId,exportOccurrenceKey(witness)));
        return row ? nullable(row,"thought_id") : null;
      }));
      check(report.sourceThoughtIds.every(id => evidence.has(id)),"inconsistent-source");
      if (published) {
        const sources = exportSources(JSON.parse(text(published,"sources_json")));
        check(protocolJson(sources.map(source => source.id)) === protocolJson(report.sourceThoughtIds) &&
          renderExportReport(report.markdown,sources) === text(published,"markdown"),"inconsistent-source");
      }
    }
  } catch { check(false,"inconsistent-source"); }
}
