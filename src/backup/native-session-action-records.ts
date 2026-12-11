import { capabilityOperation, parseCapabilityRequest } from "../domain/capability";
import { ideasSaveRequest } from "../domain/evolve-sessions";
import { nativeWorkflowArgumentsMaxBytes, nativeWorkflowResultMaxBytes, nativeWorkflowToolResponseBody } from "../domain/native-workflow-tools";
import { stepOperationScope } from "../domain/run-operations";
import { parseEnvelope, protocolJson } from "../domain/run-protocol";
import { oneOf, record } from "../domain/validation";
import { assertWeaveCapability, resolveWeavePurpose } from "../domain/weave-scheduling";
import { isManagedNativeSessionId, isNativeSessionIdentity } from "../storage/native-session-ownership";
import { sessionActionId } from "../storage/native-session-actions";
import { nativeIdeasSaveIndexBase } from "../storage/evolve-execution";
import { searchToolReply, searchToolRequest } from "../storage/search-tool-actions";
import { check as checkCapture } from "./capture-files";
import type { RawRow } from "./format";
import type { CapturedTable, SqlSnapshot } from "./records";

interface Records {
  text(row: RawRow, column: string): string;
  integer(row: RawRow, column: string): bigint;
  table(snapshot: SqlSnapshot, name: string): CapturedTable;
}
const pair = (a: string,b: string) => protocolJson([a,b]);
const knowledgeTools = new Map<string,string>([
  ["thoughtloom_title_fill","title-fill"],["thoughtloom_interpretation","interpretation"],
  ["thoughtloom_development","development"],["thoughtloom_connection","connection"],
]);
const stageAck = protocolJson({ok:true,status:"staged"});
function check(value: unknown, code: "inconsistent-source"): asserts value { checkCapture(Boolean(value),code); }

/** Validate qualified action/effect relationships in the portable projection, before restore activates any guards. */
export function validatePairedActionBytes(snapshot: SqlSnapshot, {text,integer,table}: Records,
  stageMatches: (agent:string,tool:string,args:Record<string,unknown>,stage:string) => boolean): ReadonlyMap<string,RawRow> {
  const actions = snapshot.tables.find(item => item.shape.name === "native_session_actions");
  const stages = new Map<string,RawRow>();
  if (!actions) return stages;
  const rows = (name:string) => table(snapshot,name).rows;
  const index = (name:string,column:string) => new Map(rows(name).map(row => [text(row,column),row]));
  const nullable = (row:RawRow,column:string) => row.values[column].storage === "null" ? null : text(row,column);
  const runs = index("runs","id"), exports = index("export_tool_runs","run_id"), workflows = index("native_workflow_tool_runs","run_id");
  const bindings = index("agent_bindings","run_id"), prompts = index("run_steps","prompt_id");
  const replies = index("run_replies","run_id"), responses = index("responses","id");
  const thoughts = index("thoughts","id"), issued = new Map<string,RawRow[]>();
  const orderedRefs = (name: string, owner: string, ref: string) => {
    const grouped = new Map<string,string[]>();
    for (const row of rows(name).toSorted((a,b) => Number(integer(a,"position")-integer(b,"position")))) {
      const id = text(row,owner), list = grouped.get(id) ?? [];
      list.push(text(row,ref)); grouped.set(id,list);
    }
    return grouped;
  };
  const thoughtSources = orderedRefs("thought_sources","thought_id","source_id");
  const responseThoughts = orderedRefs("response_thoughts","response_id","thought_id");
  for (const row of rows("run_issued_thoughts").toSorted((a,b) => Number(integer(a,"position")-integer(b,"position")))) {
    const id = text(row,"run_id"), list = issued.get(id) ?? [];
    list.push(row); issued.set(id,list);
  }
  const saves = index("evolve_saves","thought_id"), turns = index("evolve_turns","id");
  const discoveries = index("search_discoveries","id"), origins = index("search_discovery_session_origins","operation_id");
  const searchTurns = index("search_turns","run_id");
  const searchMessages = new Map(rows("search_messages").filter(row => text(row,"role") === "assistant").map(row => [text(row,"run_id"),row]));
  const fullReads = new Set(rows("run_context").filter(row => text(row,"kind") === "thought" && integer(row,"full_read") === 1n)
    .map(row => pair(text(row,"run_id"),text(row,"ref_id"))));
  const receipts = new Map(rows("run_operation_receipts").map(row => [pair(text(row,"run_id"),text(row,"operation_id")),row]));
  const ledger = new Set<string>(), paired = new Set<string>();
  const verifiedReceipts = new Set<string>(), verifiedOrigins = new Set<string>(), delivered = new Map<string,Set<string>>();
  const verifiedIssued = new Set<string>();
  const next = new Map<string,bigint>();
  const role = (run: RawRow) => {
    const inputThoughtId = nullable(run,"input_thought_id"), subjectId = nullable(run,"weave_subject_id");
    const kind = oneOf(text(run,"kind"),"run kind",["weave","evolve"]);
    const triggerId = nullable(run,"weave_trigger_id"), subject = subjectId === null ? undefined : thoughts.get(subjectId);
    const schedule = nullable(run,"weave_schedule_kind");
    if (kind === "evolve") return {kind,inputThoughtId,intent:null,purpose:"ordinary"} as const;
    check(subject && subjectId && triggerId,"inconsistent-source");
    return {kind,inputThoughtId,intent:{subjectId,triggerId},purpose:resolveWeavePurpose(
      oneOf(text(subject,"kind"),"material kind",["media-original","captured-original","user-contribution","ai-interpretation","developing-idea","imported-original"]),
      triggerId,schedule === null ? null : oneOf(schedule,"schedule",["title-only","connection-review"]))};
  };
  try {
    for (const row of rows("native_session_ownership")) {
      const installation = text(row,"installation_id"), session = text(row,"session_id");
      check(installation === "" || isNativeSessionIdentity(installation) && isManagedNativeSessionId(session),"inconsistent-source");
      ledger.add(pair(installation,session));
    }
    for (const [id,binding] of bindings) {
      const installation = nullable(binding,"installation_id"), session = text(binding,"session_id");
      check(ledger.has(pair(installation ?? "",session)),"inconsistent-source");
      if (installation === null) continue;
      check(!ledger.has(pair("",session)) && (workflows.has(id) !== exports.has(id)),"inconsistent-source");
      paired.add(id);
    }
    for (const row of actions.rows.toSorted((a,b) => Number(integer(a,"ordinal")-integer(b,"ordinal")))) {
      const id = text(row,"run_id"), run = runs.get(id), binding = bindings.get(id), mode = workflows.get(id);
      const tool = text(row,"tool"), ordinal = integer(row,"ordinal"), opId = text(row,"operation_id");
      const argsJson = text(row,"arguments_json"), args = record(JSON.parse(argsJson));
      const result = nullable(row,"result_json"), publication = nullable(row,"publication_json"), thoughtId = nullable(row,"thought_id");
      check(paired.has(id) && run && binding && !stages.has(id) && ordinal === (next.get(id) ?? 0n) &&
        argsJson === protocolJson(args) && (!mode || Buffer.byteLength(argsJson) <= nativeWorkflowArgumentsMaxBytes) &&
        opId === sessionActionId(id,tool,args),"inconsistent-source");
      const promptId = text(run,"prompt_id"), step = prompts.get(promptId);
      check(step && text(step,"run_id") === id && integer(step,"position") === 0n && text(step,"state") !== "prepared" && step.values.input.storage === "text" &&
        (text(run,"kind") !== "search" || step.values.submit_owner.storage === "text"),"inconsistent-source");
      next.set(id,ordinal+1n);
      if (publication !== null) stages.set(id,row);
      if (!mode) continue; // Export's bounded stage and citation checks live with the Export validator.
      const names: unknown = JSON.parse(text(mode,"tools_json")), agent = text(mode,"agent");
      check(Array.isArray(names) && names.includes(tool),"inconsistent-source");
      if (result !== null) check(protocolJson(record(JSON.parse(result))) === result &&
        Buffer.byteLength(nativeWorkflowToolResponseBody(result)) <= nativeWorkflowResultMaxBytes,"inconsistent-source");
      const witnesses = delivered.get(id) ?? new Set<string>(JSON.parse(text(mode,"initial_thought_ids_json")));
      delivered.set(id,witnesses);
      if (publication !== null) {
        check(thoughtId === null && result === stageAck && Buffer.byteLength(publication) <= nativeWorkflowArgumentsMaxBytes &&
          stageMatches(agent,tool,args,publication),"inconsistent-source");
        if (agent === "thoughtloom-search") {
          check(searchToolReply(JSON.parse(publication)).sourceThoughtIds.every(ref => witnesses.has(ref)),"inconsistent-source");
        }
        continue;
      }
      if (tool === "thoughtloom_read_thought") {
        check(thoughtId !== null && args.id === thoughtId && Object.keys(args).length === 1 && fullReads.has(pair(id,thoughtId)) &&
          result === null && thoughts.has(thoughtId),"inconsistent-source");
        witnesses.add(thoughtId);
      } else if (tool === "thoughtloom_add_discovery") {
        const request = searchToolRequest(tool,args), owner = searchTurns.get(id), receipt = record(JSON.parse(result ?? "null"));
        const origin = origins.get(opId), discovery = typeof receipt.entryId === "string" ? discoveries.get(receipt.entryId) : undefined;
        check(agent === "thoughtloom-search" && request.capability === "addDiscovery" && thoughtId === null && owner && discovery &&
          text(owner,"session_id") === text(discovery,"session_id") && receipt.type === "discovery-add" &&
          (receipt.outcome === "added" || receipt.outcome === "already-active"),"inconsistent-source");
        const proposal = request.arguments;
        check(proposal.thoughtId === text(discovery,"thought_id") && [proposal.thoughtId,...proposal.evidenceThoughtIds].every(ref => witnesses.has(ref)),"inconsistent-source");
        if (receipt.outcome === "added") {
          check(origin && text(origin,"discovery_id") === receipt.entryId && text(origin,"run_id") === id && text(origin,"prompt_id") === promptId &&
            text(discovery,"added_run_id") === id && text(discovery,"added_prompt_id") === promptId &&
            text(discovery,"why") === proposal.why && text(discovery,"evidence_json") === protocolJson(proposal.evidenceThoughtIds),"inconsistent-source");
          verifiedOrigins.add(opId);
        } else check(!origin,"inconsistent-source");
      } else if (tool === "thoughtloom_save_idea") {
        const requested = ideasSaveRequest(args), saved = thoughtId === null ? undefined : saves.get(thoughtId);
        const turn = saved && turns.get(text(saved,"turn_id")), body = record(record(JSON.parse(result ?? "null")).receipt);
        check(agent === "thoughtloom-ideas" && saved && turn && text(turn,"run_id") === id &&
          text(saved,"selected_by") === "ai" && text(saved,"prompt_id") === promptId &&
          integer(saved,"selection_index") >= BigInt(nativeIdeasSaveIndexBase) &&
          integer(saved,"selection_index") <= BigInt(nativeIdeasSaveIndexBase)+ordinal &&
          body.thoughtId === thoughtId && body.parentId === requested.parentId && body.text === requested.text &&
          body.speaker === requested.speaker && body.source === requested.source && body.sourceTurnId === requested.sourceTurnId &&
          (requested.parentId === text(turn,"parent_id") || witnesses.has(requested.parentId)),"inconsistent-source");
        if (thoughtId !== null) witnesses.add(thoughtId);
      } else {
        const capability = knowledgeTools.get(tool), key = pair(id,opId), receipt = receipts.get(key);
        check(capability && receipt && text(receipt,"format") === "native" && result !== null &&
          result === text(receipt,"result_json") && thoughtId === nullable(receipt,"thought_id"),"inconsistent-source");
        const operation = capabilityOperation(parseCapabilityRequest({capability,arguments:args}));
        check(operation && protocolJson(operation) === text(receipt,"operation_json"),"inconsistent-source");
        const {kind,inputThoughtId,intent,purpose} = role(run);
        assertWeaveCapability(purpose,operation.type);
        const {subjectId,refs} = stepOperationScope({kind,inputThoughtId},intent,operation,purpose);
        check(refs.every(ref => witnesses.has(ref) && fullReads.has(pair(id,ref))),"inconsistent-source");
        const body = record(JSON.parse(result));
        check(body.type === operation.type,"inconsistent-source");
        if (operation.type === "development" || operation.type === "interpretation") {
          const effect = thoughtId === null ? undefined : thoughts.get(thoughtId);
          const parentId = operation.type === "development" ? operation.parentId : subjectId;
          const thoughtKind = operation.type === "development" ? "developing-idea" : "ai-interpretation";
          const origin = operation.type === "development" ? "development" : "weave";
          check(effect && thoughtId !== null && text(effect,"text") === operation.text && text(effect,"author") === "ai" &&
            text(effect,"kind") === thoughtKind && text(effect,"origin") === origin && nullable(effect,"parent_id") === parentId &&
            protocolJson(thoughtSources.get(thoughtId) ?? []) === protocolJson(operation.sourceIds) && fullReads.has(pair(id,thoughtId)) &&
            result === protocolJson({type:operation.type,thought:{id:thoughtId,createdAt:text(effect,"created_at"),
              title:null,titleAuthor:null,author:"ai",kind:thoughtKind,origin,parentId,sourceIds:operation.sourceIds,text:operation.text}}),
            "inconsistent-source");
          check((issued.get(id) ?? []).some(row => text(row,"operation_id") === opId && text(row,"thought_id") === thoughtId),"inconsistent-source");
          verifiedIssued.add(key);
          witnesses.add(thoughtId);
        } else {
          check(thoughtId === null,"inconsistent-source");
          if (operation.type === "title-fill") check((body.status === "filled" || body.status === "unchanged") &&
            result === protocolJson({type:operation.type,status:body.status}),"inconsistent-source");
        }
        verifiedReceipts.add(key);
      }
    }
    check(verifiedOrigins.size === origins.size,"inconsistent-source");
    const legacyDiscoveries = new Set(rows("search_discovery_native_origins").map(row => text(row,"discovery_id")));
    const sessionDiscoveries = new Set([...origins.values()].map(row => text(row,"discovery_id")));
    for (const [id,row] of discoveries) {
      check(paired.has(text(row,"added_run_id")) === sessionDiscoveries.has(id) &&
        !(sessionDiscoveries.has(id) && legacyDiscoveries.has(id)),"inconsistent-source");
    }
    for (const [key,row] of receipts) if (paired.has(text(row,"run_id"))) check(verifiedReceipts.has(key),"inconsistent-source");
    for (const id of paired) {
      const stage = stages.get(id), local = replies.get(id), assistant = searchMessages.get(id), run = runs.get(id);
      const issuedRows = issued.get(id) ?? [];
      check(run && issuedRows.every(row => verifiedIssued.has(pair(id,text(row,"operation_id")))),"inconsistent-source");
      const status = text(run,"status"), kind = text(run,"kind"), classic = kind === "evolve" && nullable(run,"input_thought_id") !== null;
      const weave = kind === "weave" ? role(run) : null;
      const sharesReply = classic || weave !== null && ["ordinary","reinterpretation","media-title-only"].includes(weave.purpose);
      if (status === "completed" && sharesReply) check(local,"inconsistent-source");
      if (local) {
        const responseId = nullable(local,"response_id"), response = responseId === null ? undefined : responses.get(responseId);
        check(sharesReply && (status === "completed" || status === "failed") && stage && response && responseId !== null &&
          nullable(local,"draft_json") === null,"inconsistent-source");
        const envelope = parseEnvelope(text(stage,"publication_json"));
        const associations = issuedRows.map(row => text(row,"thought_id"));
        if (weave?.intent) associations.unshift(weave.intent.subjectId);
        else if (associations.length === 0) associations.push(text(run,"input_thought_id"));
        check(envelope.kind === "complete" && envelope.reply === text(response,"text") &&
          text(response,"role") === (issuedRows.length ? "addendum" : "fallback") &&
          (status !== "completed" || text(response,"state") === "complete") &&
          protocolJson(responseThoughts.get(responseId)) === protocolJson(associations),"inconsistent-source");
      }
      check(!assistant || stage,"inconsistent-source");
    }
  } catch { check(false,"inconsistent-source"); }
  return stages;
}
